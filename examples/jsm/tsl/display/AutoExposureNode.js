import { Node, NodeUpdateType, StorageBufferAttribute } from 'three/webgpu';
import { Fn, If, Loop, atomicAdd, atomicExchange, atomicLoad, clamp, convertToTexture, dot, exp, exp2, float, instanceIndex, log2, luminance, mix, nodeObject, storage, uint, uniform, vec2, vec3 } from 'three/tsl';

const GRID = [ 256, 144 ]; // cells of the image, one sample each
const TAPS = 4; // bilinear taps per side of a cell: the sample is the mean of the cell, a small sun included
const BINS = 128;
const LOG_MIN = - 17; // log2 cd/m²: a moonless night under clouds
const LOG_MAX = 32; // the disc of the sun

/**
 * Post processing node for automatic exposure with the adaptation of the eye.
 *
 * Each frame, a compute shader builds a histogram of the luminance of the image ( in log units ),
 * one sample per cell of a grid, each the mean of its cell. The eye adapts to a mix of two means:
 *
 * - the mean in log units of the pixels left once the darkest and the brightest are set aside
 * ( Reinhard et al. 2002 ): the lightness of the scene;
 * - the plain mean of all of them: the light that enters the eye, from the sun or the moon in
 * view as well. The pupil closes and the scene darkens as one looks toward a light.
 *
 * The centre of the view, where the eye fixates, counts more: the fovea adapts to what it looks
 * at.
 *
 * The eye adapts toward that luminance over time, slowly when the rods see ( Krawczyk et al. 2005 ):
 *
 * ```
 * La += ( L - La ) ( 1 - exp( - Δt / τ ) ), τ = σ τrod + ( 1 - σ ) τcone, σ = 0.04 / ( 0.04 + La )
 * ```
 *
 * The adapted luminance sets the exposure: a key value that falls in dim light ( Krawczyk et al.
 * 2005 ) over the adapted luminance, α( La ) / La with α( L ) = 1.03 - 2 / ( 2 + log10( L + 1 ) ).
 * The night stays darker than the day. Everything stays on the GPU: there is no read back.
 *
 * The node is the exposure ( a float ); multiply the image by it before the tone mapping.
 *
 * ```js
 * const scenePass = pass( scene, camera );
 * const scenePassColor = scenePass.getTextureNode();
 *
 * const exposure = autoExposure( scenePassColor );
 *
 * renderPipeline.outputNode = scenePassColor.mul( exposure );
 * ```
 *
 * References:
 * - Reinhard, Stark, Shirley and Ferwerda 2002, "Photographic Tone Reproduction for Digital Images".
 * - Krawczyk, Myszkowski and Seidel 2005, "Perceptual Effects in Real-time Tone Mapping".
 *
 * @augments Node
 * @three_import import { autoExposure } from 'three/addons/tsl/display/AutoExposureNode.js';
 */
class AutoExposureNode extends Node {

	static get type() {

		return 'AutoExposureNode';

	}

	/**
	 * Constructs a new auto exposure node.
	 *
	 * @param {TextureNode} textureNode - The image to measure, in linear colour.
	 * @param {Node<float>} luminanceScaleNode - Luminance ( cd/m² ) of one unit of the image.
	 */
	constructor( textureNode, luminanceScaleNode ) {

		super( 'float' );

		/**
		 * The image to measure.
		 *
		 * @type {TextureNode}
		 */
		this.textureNode = textureNode;

		/**
		 * Luminance ( cd/m² ) of one unit of the image.
		 *
		 * @type {Node<float>}
		 */
		this.luminanceScaleNode = luminanceScaleNode;

		/**
		 * Exposure compensation, in stops.
		 *
		 * @type {UniformNode<float>}
		 */
		this.compensation = uniform( 0 );

		/**
		 * Time constant of the cones, seconds: the adaptation in daylight.
		 *
		 * @type {UniformNode<float>}
		 * @default 0.1
		 */
		this.coneTime = uniform( 0.1 );

		/**
		 * Time constant of the rods, seconds: the adaptation in the dark.
		 *
		 * @type {UniformNode<float>}
		 * @default 0.4
		 */
		this.rodTime = uniform( 0.4 );

		/**
		 * Fraction of the image, the darkest, left out of the mean in log units.
		 *
		 * @type {UniformNode<float>}
		 * @default 0.5
		 */
		this.lowPercent = uniform( 0.5 );

		/**
		 * Fraction of the image, from the darkest, kept in the mean in log units: the brightest
		 * beyond it are left out. Above 1, the brightest tenth of the image counts again, by the
		 * excess: at 2 it counts twice, and the lights in view darken the scene more.
		 *
		 * @type {UniformNode<float>}
		 * @default 0.95
		 */
		this.highPercent = uniform( 0.95 );

		/**
		 * How much the light that enters the eye counts, with the lights in view, against the
		 * lightness of the scene: 0 for the mean in log units alone, 1 for the plain mean alone.
		 *
		 * @type {UniformNode<float>}
		 * @default 0.1
		 */
		this.glare = uniform( 0.1 );

		/**
		 * Part of the measure taken where the eye fixates, the centre of the view.
		 *
		 * @type {UniformNode<float>}
		 * @default 0.3
		 */
		this.centerWeight = uniform( 0.3 );

		/**
		 * Radius of the fixation, as a fraction of the height of the view. The eye moves over
		 * what it looks at and adapts over a field much wider than the fovea: a narrow fixation
		 * meters a spot, and the exposure jumps as a light crosses it.
		 *
		 * @type {UniformNode<float>}
		 * @default 0.2
		 */
		this.centerRadius = uniform( 0.2 );

		/**
		 * The range of the adapted luminance, cd/m².
		 *
		 * @type {UniformNode<float>}
		 */
		this.minLuminance = uniform( 1e-4 );
		this.maxLuminance = uniform( 1e6 );

		this._deltaTime = uniform( 0 );
		this._reset = uniform( 1 );
		this._aspect = uniform( 1 );

		const histogram = new StorageBufferAttribute( new Uint32Array( BINS ), 1 );
		const result = new StorageBufferAttribute( new Float32Array( 2 ), 1 ); // adapted luminance and exposure

		this._histogram = storage( histogram, 'uint', BINS ).toAtomic();

		this._result = storage( result, 'float', 2 );
		this._resultRead = storage( result, 'float', 2 ).toReadOnly();

		/**
		 * The adapted luminance, cd/m².
		 *
		 * @type {Node<float>}
		 */
		this.adaptedLuminance = this._resultRead.element( 0 );

		/**
		 * The exposure ( per unit of the image ), to read in other materials: the value of this
		 * node, without running its measure again.
		 *
		 * @type {Node<float>}
		 */
		this.exposureNode = this._resultRead.element( 1 ).mul( luminanceScaleNode );

		this._histogramCompute = null;
		this._averageCompute = null;

		this.updateBeforeType = NodeUpdateType.FRAME;

	}

	/**
	 * Adapts at once on the next frame: after a cut, say.
	 */
	reset() {

		this._reset.value = 1;

	}

	updateBefore( frame ) {

		const { renderer } = frame;

		const image = this.textureNode.value.image;
		if ( image && image.width > 0 && image.height > 0 ) this._aspect.value = image.width / image.height;

		this._deltaTime.value = Math.min( frame.deltaTime, 0.25 );

		renderer.compute( this._histogramCompute );
		renderer.compute( this._averageCompute );

		this._reset.value = 0;

	}

	setup() {

		const textureNode = this.textureNode;
		const step = ( LOG_MAX - LOG_MIN ) / BINS;

		this._histogramCompute = Fn( () => {

			const cell = vec2( instanceIndex.mod( GRID[ 0 ] ), instanceIndex.div( GRID[ 0 ] ) ).toVar();

			// the mean of the cell
			let sum = vec3( 0 );

			for ( let i = 0; i < TAPS; i ++ ) {

				for ( let j = 0; j < TAPS; j ++ ) {

					const uvNode = cell.add( vec2( ( i + 0.5 ) / TAPS, ( j + 0.5 ) / TAPS ) ).div( vec2( ...GRID ) );
					sum = sum.add( textureNode.sample( uvNode ).level( 0 ).rgb );

				}

			}

			const L = luminance( sum.div( TAPS * TAPS ) ).mul( this.luminanceScaleNode ).max( 1e-30 );
			const bin = clamp( log2( L ).sub( LOG_MIN ).div( step ), 0, BINS - 1 );

			// the fixation: a part of the whole measure in a Gaussian around the centre
			const d = cell.add( 0.5 ).div( vec2( ...GRID ) ).sub( 0.5 ).mul( vec2( this._aspect, 1 ) );
			const radius2 = this.centerRadius.mul( this.centerRadius );
			const peak = this.centerWeight.div( this.centerWeight.oneMinus().max( 1e-3 ) ).mul( this._aspect ).div( radius2.mul( Math.PI ) );
			const weight = exp( dot( d, d ).div( radius2 ).negate() ).mul( peak ).add( 1 ).mul( 4 ).round();

			atomicAdd( this._histogram.element( uint( bin ) ), uint( weight ) );

		} )().compute( GRID[ 0 ] * GRID[ 1 ], [ 64 ] ).setName( 'Auto Exposure / Histogram' );

		this._averageCompute = Fn( () => {

			const total = float( 0 ).toVar();

			Loop( BINS, ( { i } ) => {

				total.addAssign( float( atomicLoad( this._histogram.element( i ) ) ) );

			} );

			// the mean in log units of the pixels between the two fractions, the plain mean of all,
			// and clear the histogram
			const low = total.mul( this.lowPercent.min( 1 ) ).toVar(), high = total.mul( this.highPercent.min( 1 ).max( this.lowPercent ) ).toVar();
			const top = total.mul( 0.9 ).toVar(); // the brightest tenth
			const below = float( 0 ).toVar(), sum = float( 0 ).toVar(), weight = float( 0 ).toVar(), light = float( 0 ).toVar(), topSum = float( 0 ).toVar();

			Loop( BINS, ( { i } ) => {

				const count = float( atomicExchange( this._histogram.element( i ), uint( 0 ) ) ).toVar();
				const kept = clamp( below.add( count ), low, high ).sub( clamp( below, low, high ) );
				const brightest = clamp( below.add( count ), top, total ).sub( clamp( below, top, total ) );
				const center = float( i ).add( 0.5 ).mul( step ).add( LOG_MIN ).toVar();

				sum.addAssign( kept.mul( center ) );
				weight.addAssign( kept );
				topSum.addAssign( brightest.mul( center ) );
				light.addAssign( count.mul( exp2( center ) ) );
				below.addAssign( count );

			} );

			// past 1, the brightest tenth counts again, by the excess
			const excess = this.highPercent.sub( 1 ).max( 0 ).toVar();
			sum.addAssign( topSum.mul( excess ) );
			weight.addAssign( total.mul( 0.1 ).mul( excess ) );

			const lightness = sum.div( weight.max( 1e-6 ) );
			const received = log2( light.div( total.max( 1e-6 ) ).max( 1e-30 ) );
			const L = clamp( exp2( mix( lightness, received, this.glare ) ), this.minLuminance, this.maxLuminance ).toVar();

			// the eye adapts in time, as the rods see more slowly than the cones
			const adapted = this._result.element( 0 ).toVar();

			If( adapted.lessThanEqual( 0 ).or( this._reset.greaterThan( 0 ) ), () => {

				adapted.assign( L );

			} );

			const rods = float( 0.04 ).div( adapted.add( 0.04 ) );
			const tau = mix( this.coneTime, this.rodTime, rods ).max( 1e-4 );

			adapted.addAssign( L.sub( adapted ).mul( exp( this._deltaTime.negate().div( tau ) ).oneMinus() ) );

			// the key falls in dim light: the night looks dark
			const key = float( 1.03 ).sub( float( 2 ).div( log2( adapted.add( 1 ) ).mul( Math.LOG10E / Math.LOG2E ).add( 2 ) ) );

			this._result.element( 0 ).assign( adapted );
			this._result.element( 1 ).assign( key.div( adapted ).mul( exp2( this.compensation ) ) );

		} )().compute( 1 ).setName( 'Auto Exposure / Adaptation' );

		// the exposure of the image ( per unit of it, not per cd/m² )
		return this.exposureNode;

	}

	dispose() {

		this._histogram.value.dispose();
		this._result.value.dispose();

		if ( this._histogramCompute !== null ) this._histogramCompute.dispose();
		if ( this._averageCompute !== null ) this._averageCompute.dispose();

	}

}

export default AutoExposureNode;

/**
 * TSL function for automatic exposure with the adaptation of the eye.
 *
 * @tsl
 * @function
 * @param {Node<vec4>} node - The image to measure, in linear colour.
 * @param {Node<float>|number} [luminanceScale=1] - Luminance ( cd/m² ) of one unit of the image.
 * @returns {AutoExposureNode}
 */
export const autoExposure = ( node, luminanceScale = 1 ) => new AutoExposureNode( convertToTexture( node ), nodeObject( typeof luminanceScale === 'number' ? float( luminanceScale ) : luminanceScale ) );
