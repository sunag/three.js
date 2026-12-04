import {
	BufferAttribute,
	BufferGeometry,
	Color,
	FrontSide,
	HalfFloatType,
	LinearFilter,
	LinearMipmapLinearFilter,
	Mesh,
	NoBlending,
	NodeMaterial,
	RGBAFormat,
	RepeatWrapping,
	StorageTexture,
	Vector2,
	Vector3,
	Vector4
} from 'three/webgpu';

import {
	Fn, If, abs, atan, cameraFar, cosh, cross, log, tanh, cameraNear, cameraPosition, cameraViewMatrix, clamp, cos, dot, exp, exp2, float, floor, fract, instanceIndex,
	instancedArray, invocationLocalIndex, length, linearDepth, log2, max, min, mix, normalize, positionGeometry, positionView, positionWorld, pow,
	reflect, round, screenUV, select, sin, smoothstep, sqrt, texture, textureStore, uint, uniform, uvec2, varyingProperty, vec2, vec3, vec4,
	viewportDepthTexture, viewportSharedTexture, workgroupArray, workgroupBarrier, workgroupId
} from 'three/tsl';

const G = 9.81;
const TWO_PI = 2 * Math.PI;
const IOR = 1.333;

/**
 * An ocean surface for the {@link WebGPURenderer}: FFT waves in compute shaders,
 * on a camera-centred clipmap mesh, lit by the sun and a sky.
 *
 * Waves (Tessendorf 2001):
 * - a fetch-limited JONSWAP spectrum (Hasselmann et al. 1973) with the
 *   Donelan-Banner directional spreading, as recommended by Horvath 2015;
 * - several cascades of different patch sizes, each owning a band of wavenumbers,
 *   so that the tiles never repeat visibly;
 * - choppy waves from the horizontal displacement, whitecaps where the
 *   Jacobian of that displacement folds the surface;
 * - the angular frequencies are rounded to a multiple of 2π / 256 s, so the
 *   clock loops (Tessendorf 2001, "looping in time").
 *
 * Shading (Bruneton et al. 2010):
 * - the slope variance of the waves the mesh and the mipmaps cannot resolve is
 *   the roughness: what the cascades filter away is recovered from mipmapped
 *   first and second slope moments (LEAN mapping, Olano and Baker 2010), and the
 *   ripples below the finest cascade from the Cox and Munk 1954 total minus what
 *   the spectrum resolves;
 * - the sun is reflected with that anisotropic Gaussian slope distribution and its
 *   Smith shadowing, the sky with the mean Fresnel of the distribution;
 * - the refracted light: what lies behind the surface (the viewport colour and
 *   depth), absorbed along the path through the water, and the light the water
 *   body scatters, both from the absorption and scattering coefficients of the
 *   water (pure sea water by default: Pope and Fry 1997, Smith and Baker 1981),
 *   with the analytic single scattering of Premože and Ashikhmin 2001.
 *
 * Optimizations, besides the GPU FFT itself:
 * - the eight real fields of a cascade are transformed as four complex ones
 *   (two real FFTs for one, Press et al., Numerical Recipes 12.3);
 * - a whole row or column is transformed by one workgroup in workgroup memory:
 *   two dispatches per frame for all the cascades instead of log2( size ) passes
 *   per axis; the time evolution of the spectrum happens while it is loaded;
 * - the clipmap is a single static geometry (Losasso and Hoppe 2004), snapped and
 *   morphed in the vertex shader (Strugar 2009), one draw call.
 *
 * ```js
 * const ocean = new OceanMesh( { skyColor: ( direction ) => atmosphere.skyColor( direction ) } );
 * scene.add( ocean );
 *
 * // per frame
 * ocean.update( renderer, delta );
 * ```
 *
 * References:
 * - Tessendorf 2001, Simulating Ocean Water, SIGGRAPH course notes.
 * - Hasselmann et al. 1973, Measurements of Wind-Wave Growth and Swell Decay during the Joint North Sea Wave Project (JONSWAP).
 * - Donelan, Hamilton and Hui 1985, Directional Spectra of Wind-Generated Waves.
 * - Horvath 2015, Empirical Directional Wave Spectra for Computer Graphics, DigiPro.
 * - Bruneton, Neyret and Holzschuch 2010, Real-time Realistic Ocean Lighting using Seamless Transitions from Geometry to BRDF, Eurographics.
 * - Olano and Baker 2010, LEAN Mapping, I3D.
 * - Cox and Munk 1954, Measurement of the Roughness of the Sea Surface from Photographs of the Sun's Glitter.
 * - Pope and Fry 1997, Absorption spectrum (380-700 nm) of pure water.
 * - Smith and Baker 1981, Optical properties of the clearest natural waters (200-800 nm).
 * - Premože and Ashikhmin 2001, Rendering Natural Waters, Computer Graphics Forum.
 * - McCowan 1894, On the highest wave of permanent type.
 * - Losasso and Hoppe 2004, Geometry Clipmaps, SIGGRAPH.
 * - Strugar 2009, Continuous Distance-Dependent Level of Detail for Rendering Heightmaps, JGT.
 * - Press et al., Numerical Recipes, 12.3: FFT of Real Functions.
 * - Wallace 2016, Rendering Realtime Caustics in WebGL.
 *
 * @augments Mesh
 * @three_import import { OceanMesh } from 'three/addons/objects/OceanMesh.js';
 */
class OceanMesh extends Mesh {

	/**
	 * Constructs a new ocean.
	 *
	 * @param {Object} [parameters] - The parameters.
	 * @param {number} [parameters.size=256] - FFT size of a cascade (a power of two, at most 512).
	 * @param {Array<number>} [parameters.patches=[ 397, 61.3, 9.7 ]] - Patch size of each cascade, metres, decreasing.
	 * @param {number} [parameters.windSpeed=8] - Wind speed 10 m above the sea, m/s.
	 * @param {number} [parameters.windDirection=0] - Direction the wind blows toward, radians ( atan2( z, x ) ).
	 * @param {number} [parameters.fetch=100000] - Distance of open water upwind, metres.
	 * @param {number} [parameters.resolution=128] - Cells per side of a clipmap level.
	 * @param {number} [parameters.levels=12] - Clipmap levels.
	 * @param {number} [parameters.cellSize=0.25] - Cell size of the finest level, metres.
	 * @param {?function(Node<vec3>): Node<vec3>} [parameters.skyColor=null] - Radiance of the sky in a direction, without the sun.
	 * @param {?function(Node<vec2>): Node<float>} [parameters.seabedHeight=null] - World height of the sea floor at a world xz, for shallow water.
	 */
	constructor( parameters = {} ) {

		const {
			size = 256,
			patches = [ 397, 61.3, 9.7 ],
			windSpeed = 8,
			windDirection = 0,
			fetch = 100000,
			resolution = 128,
			levels = 12,
			cellSize = 0.25,
			skyColor = null,
			seabedHeight = null
		} = parameters;

		const geometry = createClipmapGeometry( resolution, levels );

		super( geometry );

		this.isOceanMesh = true;
		this.type = 'OceanMesh';
		this.frustumCulled = false;

		/**
		 * The FFT waves.
		 *
		 * @type {OceanWaves}
		 */
		this.waves = new OceanWaves( { size, patches, fetch } );
		this.waves.setSeaState( windSpeed, windDirection );

		/**
		 * World height of the still water.
		 *
		 * @type {UniformNode<float>}
		 */
		this.seaLevel = uniform( 0 );

		/**
		 * Unit vector toward the sun.
		 *
		 * @type {UniformNode<vec3>}
		 */
		this.sunDirection = uniform( new Vector3( 0, 1, 0 ) );

		/**
		 * Illuminance of the sun at sea level ( its colour times its intensity ).
		 *
		 * @type {UniformNode<color>}
		 */
		this.sunColor = uniform( new Color( 1, 1, 1 ) );

		/**
		 * Absorption coefficients of the water, 1/m (Pope and Fry 1997, pure water, at about 650, 550 and 450 nm).
		 *
		 * @type {UniformNode<vec3>}
		 */
		this.absorption = uniform( new Vector3( 0.34, 0.0565, 0.0092 ) );

		/**
		 * Scattering coefficients of the water, 1/m (pure sea water, λ^-4.32 after Morel 1974, at the same wavelengths).
		 * Raise them for turbid water.
		 *
		 * @type {UniformNode<vec3>}
		 */
		this.scattering = uniform( new Vector3( 0.00093, 0.0019, 0.0045 ) );

		/**
		 * Strength of the refraction of what lies behind the surface (a screen-space offset).
		 *
		 * @type {UniformNode<float>}
		 */
		this.refractionStrength = uniform( 0.04 );

		/**
		 * Foam: x = whitecaps, y = shore foam, z = width of the shore foam (metres of water).
		 *
		 * @type {UniformNode<vec3>}
		 */
		this.foam = uniform( new Vector3( 1, 1, 0.6 ) );

		/**
		 * Distances (metres) over which the displacement of the waves fades out, far from the camera.
		 *
		 * @type {UniformNode<vec2>}
		 */
		this.waveFade = uniform( new Vector2( 4000, 12000 ) );

		this.resolution = resolution;
		this.levels = levels;
		this.cellSize = cellSize;
		this._skyColor = skyColor !== null ? skyColor : () => vec3( 0.03, 0.05, 0.09 );
		this._seabedHeight = seabedHeight;

		this.material = this._createMaterial();

	}

	/**
	 * Sets the sea state. The spectrum is rebuilt when it changed noticeably.
	 *
	 * @param {number} windSpeed - Wind speed 10 m above the sea, m/s.
	 * @param {number} windDirection - Direction the wind blows toward, radians.
	 */
	setSeaState( windSpeed, windDirection ) {

		this.waves.setSeaState( windSpeed, windDirection );

	}

	/**
	 * Advances the waves. Call once per frame before rendering.
	 *
	 * @param {Renderer} renderer - The renderer.
	 * @param {number} delta - Seconds since the last frame.
	 */
	update( renderer, delta ) {

		this.waves.update( renderer, delta );

	}

	// ------------------------------------------------------------------ helpers for other materials

	/**
	 * Light that reaches a point under the water from the sun, relative to the light above:
	 * the caustics of the waves and the attenuation along the refracted path. For the
	 * `colorNode` of the sun light, so that every lit material receives it.
	 *
	 * ```js
	 * sunLight.colorNode = uniform( sunLight.color ).mul( ocean.sunlightNode( positionWorld ) );
	 * ```
	 *
	 * @param {Node<vec3>} positionNode - World position.
	 * @return {Node<vec3>}
	 */
	sunlightNode( positionNode ) {

		return Fn( () => {

			const depth = this.seaLevel.sub( positionNode.y ).toVar();
			const result = vec3( 1 ).toVar();

			If( depth.greaterThan( 0 ), () => {

				const L = this.sunDirection;
				// the sun ray refracted by the still surface (Snell)
				const sinI = sqrt( L.y.mul( L.y ).oneMinus().max( 0 ) );
				const cosT = sqrt( sinI.div( IOR ).pow( 2 ).oneMinus().max( 0 ) ).max( 0.05 ).toVar();
				const horizontal = normalize( L.xz.add( vec2( 1e-5, 0 ) ) ).mul( sinI.div( IOR ) );
				const surface = positionNode.xz.add( horizontal.mul( depth.div( cosT ) ) );

				const extinction = this.absorption.add( this.scattering );
				const caustics = this.waves.causticsAt( surface, depth ).mul( smoothstep( 0, 0.3, depth ) ).add( smoothstep( 0, 0.3, depth ).oneMinus() );

				result.assign( exp( extinction.mul( depth.div( cosT ) ).negate() ).mul( caustics ).mul( smoothstep( - 0.02, 0.1, L.y ) ) );

			} );

			return result;

		} )();

	}

	/**
	 * Attenuation of the ambient light at a point under the water (the light that comes
	 * down through the water column), for the `aoNode` of the sea floor materials.
	 *
	 * @param {Node<vec3>} positionNode - World position.
	 * @return {Node<float>}
	 */
	ambientNode( positionNode ) {

		const depth = this.seaLevel.sub( positionNode.y ).max( 0 );
		// diffuse attenuation, a mean cosine of 0.8 for the downwelling light
		const kd = dot( this.absorption.add( this.scattering.mul( 0.5 ) ), vec3( 0.2126, 0.7152, 0.0722 ) ).div( 0.8 );

		return exp( kd.mul( depth ).negate() );

	}

	// ------------------------------------------------------------------ material

	_createMaterial() {

		const waves = this.waves;
		const { resolution, cellSize } = this;
		const vRest = varyingProperty( 'vec2', 'vOceanRest' );
		const vScale = varyingProperty( 'float', 'vOceanScale' );
		const vCell = varyingProperty( 'float', 'vOceanCell' );
		const seabed = this._seabedHeight;

		// shallow water: waves no higher than 0.78 times the depth (McCowan 1894)
		const shallowScale = ( xz ) => {

			if ( seabed === null ) return float( 1 );

			const depth = this.seaLevel.sub( seabed( xz ) ).max( 0 );
			return min( depth.mul( 0.78 ).div( waves.significantHeight.max( 0.05 ) ), 1 ).mul( smoothstep( 0, 0.4, depth ) );

		};

		// -------------------------------------------------------------- vertex

		const vertex = Fn( () => {

			const grid = positionGeometry.xz;
			const cell = float( cellSize ).mul( exp2( positionGeometry.y ) ).toVar();
			const snap = cell.mul( 2 );
			const camera = cameraPosition.xz.toVar();

			const centre = floor( camera.div( snap ).add( 0.5 ) ).mul( snap );
			const p = centre.add( grid.mul( cell ) ).toVar();

			// odd vertices slide onto the grid of the next level toward the edge of a level
			const reach = cell.mul( resolution / 2 - 1 );
			const away = max( abs( p.x.sub( camera.x ) ), abs( p.y.sub( camera.y ) ) );
			const morph = smoothstep( reach.mul( 0.66 ), reach.mul( 0.9 ), away );
			const odd = grid.sub( floor( grid.mul( 0.5 ) ).mul( 2 ) );
			p.subAssign( odd.mul( cell ).mul( morph ) );

			const distance = length( cameraPosition.sub( vec3( p.x, this.seaLevel, p.y ) ) );
			const scale = smoothstep( this.waveFade.x, this.waveFade.y, distance ).oneMinus().mul( shallowScale( p ) ).toVar();

			vRest.assign( p );
			vScale.assign( scale );
			vCell.assign( cell );

			const offset = waves.displacementAt( p, cell ).mul( scale );

			return vec3( p.x.add( offset.x ), this.seaLevel.add( offset.y ), p.y.add( offset.z ) );

		} );

		// -------------------------------------------------------------- fragment

		const surface = Fn( () => {

			const rest = vRest.toVar();
			const scale = vScale.toVar();
			const toEye = cameraPosition.sub( positionWorld ).toVar();
			const dist = length( toEye ).toVar();
			const V = toEye.div( dist ).toVar();

			// slopes and their variance ( LEAN ), x and z axes
			const moments = waves.slopeMomentsAt( rest ).toVar();
			const slope = moments.xy.mul( scale ).toVar();
			const variance = moments.zw.mul( scale.mul( scale ) ).add( waves.residualVariance ).max( 2e-5 ).toVar();
			const N = normalize( vec3( slope.x.negate(), 1, slope.y.negate() ) ).toVar();

			const L = this.sunDirection;
			const sun = this.sunColor.mul( smoothstep( - 0.02, 0.02, L.y ) );

			// the sun, reflected by the distribution of slopes ( Bruneton et al. 2010 )
			const glitter = sun.mul( reflectedSunRadiance( L, V, N, variance ) ).toVar();

			// the sky, with the mean Fresnel of the distribution; rays that dive get the horizon
			const fresnel = meanFresnel( V, N, variance ).toVar();
			const R = reflect( V.negate(), N ).toVar();
			const sky = this._skyColor( normalize( vec3( R.x, max( R.y, 0.002 ), R.z ) ) ).toVar();

			// what lies behind the surface, and how much water there is in between
			const viewZ = positionView.z.negate().toVar();
			const sceneZ = ( uv ) => linearDepth( viewportDepthTexture( uv ) ).mul( cameraFar.sub( cameraNear ) ).add( cameraNear );

			const viewNormal = cameraViewMatrix.mul( vec4( N, 0 ) ).xyz;
			const offset = vec2( viewNormal.x, viewNormal.y.negate() ).mul( this.refractionStrength ).div( max( viewZ.mul( 0.02 ), 1 ) ).toVar();
			const uv = screenUV.add( offset.mul( smoothstep( 0, 2, sceneZ( screenUV ).sub( viewZ ) ) ) ).toVar();
			// what the offset fetched lies in front of the surface: no refraction
			uv.assign( select( sceneZ( uv ).lessThan( viewZ ), screenUV, uv ) );

			const path = sceneZ( uv ).sub( viewZ ).max( 0 ).mul( dist.div( viewZ ) ).min( 1e4 ).toVar();

			// the water body ( Premože and Ashikhmin 2001 ): light coming down, attenuated, and
			// scattered once toward the eye along the refracted path
			const extinction = this.absorption.add( this.scattering ).toVar();
			const NdotV = dot( N, V ).toVar();
			const cosT = sqrt( NdotV.mul( NdotV ).oneMinus().div( IOR * IOR ).oneMinus().max( 0 ) ).toVar(); // cosine of the refracted ray
			const down = extinction.mul( cosT ); // the light going down, per metre along the ray
			const sky0 = this._skyColor( vec3( 0, 1, 0 ) ).mul( Math.PI ).toVar();
			const transmitted = sun.mul( max( L.y, 0 ) ).add( sky0 ).toVar(); // irradiance just below the surface
			const k = extinction.add( down );
			const body = transmitted.mul( this.scattering ).div( 4 * Math.PI ).div( k ).mul( exp( k.mul( path ).negate() ).oneMinus() );

			const behind = viewportSharedTexture( uv ).rgb;
			const refracted = behind.mul( exp( extinction.mul( path ).negate() ) ).add( body );

			// whitecaps, and foam where the water meets the shore
			const foamPattern = waves.foamPatternAt( rest ).toVar();
			const caps = smoothstep( 0.25, 0.9, waves.foamAt( rest ).mul( scale ).mul( foamPattern.r.mul( 0.8 ).add( 0.4 ) ) ).mul( this.foam.x );
			const waterDepth = path.mul( max( V.y, 0.05 ) ).toVar(); // roughly the depth of water under the surface
			const surf = smoothstep( 0, this.foam.z, waterDepth ).oneMinus().toVar(); // 1 at the waterline, 0 past the surf zone
			// broken bores running ashore: each front crosses the surf zone in 4 s, its foam trailing behind it
			const front = fract( waterDepth.div( this.foam.z ).mul( 2 ).add( waves.time.mul( 0.125 ) ).add( foamPattern.r.mul( 0.3 ) ) );
			const bores = smoothstep( 0.55, 0.6, front ).mul( front.oneMinus().mul( 2.5 ) );
			const coverage = bores.add( surf.mul( 0.5 ) ).mul( surf );
			const shore = smoothstep( 0.3, 0.8, coverage.mul( foamPattern.g.mul( 0.8 ).add( 0.3 ) ) ).mul( this.foam.y );
			const foam = clamp( max( caps, shore ), 0, 1 ).toVar();
			const foamLight = sun.mul( max( dot( N, L ), 0 ) ).add( sky0 ).mul( 0.8 / Math.PI );

			// combine; the surface fades into what is behind it at the waterline
			const edge = smoothstep( 0, 0.05, waterDepth );
			const reflected = sky.mul( fresnel ).add( glitter );
			const color = refracted.mul( fresnel.oneMinus() ).add( reflected.mul( edge ) );

			return mix( color, foamLight, foam );

		} );

		const material = new NodeMaterial();
		material.name = 'OceanMesh';
		material.lights = false;
		material.fog = true;
		material.side = FrontSide;
		// drawn after the opaque scene, which it refracts; it replaces what is behind it
		material.transparent = true;
		material.blending = NoBlending;
		material.depthWrite = true;
		material.positionNode = vertex();
		material.colorNode = surface();

		return material;

	}

	/**
	 * Frees the GPU resources.
	 */
	dispose() {

		this.waves.dispose();
		this.geometry.dispose();
		this.material.dispose();

	}

}

// ---------------------------------------------------------------------- Bruneton et al. 2010

/** Complementary error function, Abramowitz and Stegun style rational approximation used by Bruneton, x > 0. */
const erfc = ( x ) => exp( x.mul( x ).negate() ).mul( 2 ).div( x.mul( 2.319 ).add( sqrt( x.mul( x ).mul( 1.52 ).add( 4 ) ) ) );

/** Smith shadowing of a Gaussian slope distribution of variance sigma2 seen at cosTheta. */
const smithLambda = ( cosTheta, sigma2 ) => {

	const v = cosTheta.div( sqrt( cosTheta.mul( cosTheta ).oneMinus().max( 1e-6 ).mul( sigma2.mul( 2 ) ) ) ).max( 1e-4 ).toVar();
	return exp( v.mul( v ).negate() ).sub( v.mul( Math.sqrt( Math.PI ) ).mul( erfc( v ) ) ).div( v.mul( 2 * Math.sqrt( Math.PI ) ) ).max( 0 );

};

/** Slope variance seen along the azimuth of a direction, in the frame ( Tx, Ty ) of the variances. */
const varianceAlong = ( D, Tx, Ty, variance ) => {

	const c = vec2( dot( D, Tx ), dot( D, Ty ) ).toVar();
	const h = c.mul( c ).toVar(); // cos^2 and sin^2 of the azimuth, times sin^2 of the zenith angle
	return dot( h.div( h.x.add( h.y ).max( 1e-6 ) ), variance );

};

/** Tangent frame of the mean surface, close to the world x and z axes of the variances. */
const tangentFrame = ( N ) => {

	const Tx = normalize( vec3( N.y, N.x.negate(), 0 ) );
	return { Tx, Ty: cross( Tx, N ) };

};

/**
 * Sun light reflected by an anisotropic Gaussian distribution of slopes, per unit of
 * sun illuminance: Bruneton 2010's reflectedSunRadiance(), with the azimuthal
 * variances computed from cos^2 of the azimuth (the reference takes an angle for
 * its tangent there).
 */
const reflectedSunRadiance = /*@__PURE__*/ Fn( ( [ L, V, N, variance ] ) => {

	const { Tx, Ty } = tangentFrame( N );
	const H = normalize( L.add( V ) ).toVar();
	const zH = max( dot( H, N ), 1e-3 ).toVar();
	const zeta = vec2( dot( H, Tx ), dot( H, Ty ) ).div( zH ); // slopes of the facet
	const p = exp( dot( zeta.mul( zeta ).div( variance ), vec2( - 0.5 ) ) ).div( sqrt( variance.x.mul( variance.y ) ).mul( TWO_PI ) );

	const zL = max( dot( L, N ), 0.01 ), zV = max( dot( V, N ), 0.01 );
	const fresnel = pow( dot( V, H ).oneMinus().max( 0 ), 5 ).mul( 0.98 ).add( 0.02 );
	const shadowing = smithLambda( zL, varianceAlong( L, Tx, Ty, variance ) ).add( smithLambda( zV, varianceAlong( V, Tx, Ty, variance ) ) ).add( 1 );

	return select( dot( L, N ).greaterThan( 0 ), fresnel.mul( p ).div( shadowing.mul( zV ).mul( zH.pow( 4 ) ).mul( 4 ) ), float( 0 ) );

}, { L: 'vec3', V: 'vec3', N: 'vec3', variance: 'vec2', return: 'float' } );

/** Mean Fresnel reflectance of a Gaussian distribution of slopes ( Bruneton 2010 ). */
const meanFresnel = /*@__PURE__*/ Fn( ( [ V, N, variance ] ) => {

	const { Tx, Ty } = tangentFrame( N );
	const sigmaV = sqrt( varianceAlong( V, Tx, Ty, variance ) );
	const cosThetaV = max( dot( V, N ), 0 );

	return pow( cosThetaV.oneMinus(), exp( sigmaV.mul( - 2.69 ) ).mul( 5 ) ).div( pow( sigmaV, 1.5 ).mul( 22.7 ).add( 1 ) ).mul( 0.98 ).add( 0.02 );

}, { V: 'vec3', N: 'vec3', variance: 'vec2', return: 'float' } );

// ---------------------------------------------------------------------- waves

const OMEGA_STEP = TWO_PI / 256; // the clock loops every 256 s
const BAND_SPLIT = 6; // a cascade keeps the waves longer than BAND_SPLIT texels of the next one
const CAUSTIC_DEPTHS = [ 1, 4 ]; // metres
const CAUSTIC_STENCIL = 3; // texels, half width of the curvature stencil

/**
 * Fetch-limited JONSWAP parameters (Horvath 2015, after Hasselmann et al. 1973).
 *
 * @param {number} windSpeed - m/s.
 * @param {number} fetch - m.
 * @return {{alpha: number, peak: number}} Phillips constant and peak angular frequency.
 */
function jonswapParameters( windSpeed, fetch ) {

	const u = Math.max( windSpeed, 0.5 );

	return {
		alpha: 0.076 * Math.pow( u * u / ( fetch * G ), 0.22 ),
		peak: 22 * Math.pow( G * G / ( u * fetch ), 1 / 3 )
	};

}

/** JONSWAP S( ω ), m² s. */
function jonswap( omega, alpha, peak, gamma = 3.3 ) {

	const sigma = omega <= peak ? 0.07 : 0.09;
	const r = Math.exp( - ( ( omega - peak ) ** 2 ) / ( 2 * sigma * sigma * peak * peak ) );

	return alpha * G * G / omega ** 5 * Math.exp( - 1.25 * ( peak / omega ) ** 4 ) * Math.pow( gamma, r );

}

/** Variance of the height and of the slopes in a band of wavenumbers. */
function bandStatistics( windSpeed, fetch, kMin, kMax ) {

	const { alpha, peak } = jonswapParameters( windSpeed, fetch );
	const steps = 128;
	const a = Math.log( Math.max( kMin, 1e-4 ) ), b = Math.log( kMax );
	let height = 0, slope = 0;

	for ( let i = 0; i < steps; i ++ ) {

		const k = Math.exp( a + ( i + 0.5 ) / steps * ( b - a ) );
		const dk = k * ( b - a ) / steps;
		const omega = Math.sqrt( G * k );
		const s = jonswap( omega, alpha, peak ) * G / ( 2 * omega ) * dk; // S( k ) dk = S( ω ) dω
		height += s;
		slope += s * k * k;

	}

	return { height, slope };

}

/** Amplitude of the wave ( kx, kz ) of a cascade: sqrt( S( kx, kz ) dk² / 2 ) ( Tessendorf 2001, eq. 42 ). */
const waveAmplitude = /*@__PURE__*/ Fn( ( [ kx, kz, dk, kMin, kMax, sea ] ) => {

	const k = sqrt( kx.mul( kx ).add( kz.mul( kz ) ) ).toVar();
	const omega = sqrt( k.mul( G ) ).max( 1e-4 ).toVar();
	const peak = sea.z;

	// JONSWAP
	const sigma = select( omega.lessThanEqual( peak ), float( 0.07 ), float( 0.09 ) );
	const offPeak = omega.sub( peak ).toVar();
	const r = exp( offPeak.mul( offPeak ).div( sigma.mul( sigma ).mul( peak ).mul( peak ).mul( 2 ) ).negate() );
	const spectrum = sea.y.mul( G * G ).div( omega.pow( 5 ) ).mul( exp( peak.div( omega ).pow( 4 ).mul( - 1.25 ) ) ).mul( pow( 3.3, r ) );

	// Donelan-Banner spreading around the wind
	const w = omega.div( peak ).toVar();
	const beta = select( w.lessThan( 0.95 ), pow( w, 1.3 ).mul( 2.61 ),
		select( w.lessThan( 1.6 ), pow( w, - 1.3 ).mul( 2.28 ), pow( 10, exp( log( w.mul( w ) ).mul( - 0.567 ) ).mul( 0.8393 ).sub( 0.4 ) ) ) ).toVar();
	const theta = atan( kz, kx ).sub( sea.x ).toVar();
	const wrapped = theta.sub( floor( theta.add( Math.PI ).div( TWO_PI ) ).mul( TWO_PI ) );
	const sech = float( 1 ).div( cosh( beta.mul( wrapped ) ) );
	const spreading = beta.div( tanh( beta.mul( Math.PI ) ).mul( 2 ) ).mul( sech ).mul( sech );

	// S( kx, kz ) = S( ω ) D( θ ) dω/dk / k
	const density = spectrum.mul( spreading ).mul( G ).div( omega.mul( 2 ) ).div( max( k, 1e-6 ) );
	const inside = k.greaterThanEqual( kMin ).and( k.lessThan( kMax ) ).and( k.greaterThan( 1e-6 ) );

	return select( inside, sqrt( max( density, 0 ).mul( dk ).mul( dk ).div( 2 ) ), float( 0 ) );

}, { kx: 'float', kz: 'float', dk: 'float', kMin: 'float', kMax: 'float', sea: 'vec4', return: 'float' } );

/** PCG hash (Jarzynski and Olano 2020). */
const pcg = ( v ) => {

	const state = v.mul( uint( 747796405 ) ).add( uint( 2891336453 ) );
	const word = state.shiftRight( state.shiftRight( uint( 28 ) ).add( uint( 4 ) ) ).bitXor( state ).mul( uint( 277803737 ) );
	return word.shiftRight( uint( 22 ) ).bitXor( word );

};

const random = ( v ) => float( pcg( v ).shiftRight( uint( 8 ) ) ).add( 1 ).div( 16777217 );

/** Complex Gaussian of unit variance per component (Box-Muller). */
const gaussian = ( seed ) => {

	const radius = sqrt( log( random( seed ) ).mul( - 2 ) );
	const angle = random( seed.add( uint( 0x9e3779b9 ) ) ).mul( TWO_PI );
	return vec2( cos( angle ), sin( angle ) ).mul( radius );

};

const cmul = ( a, b ) => vec2( a.x.mul( b.x ).sub( a.y.mul( b.y ) ), a.x.mul( b.y ).add( a.y.mul( b.x ) ) );

/** Two complex products at once: ( v.xy, v.zw ) times w. */
const cmul2 = ( v, w ) => vec4(
	v.x.mul( w.x ).sub( v.y.mul( w.y ) ), v.x.mul( w.y ).add( v.y.mul( w.x ) ),
	v.z.mul( w.x ).sub( v.w.mul( w.y ) ), v.z.mul( w.y ).add( v.w.mul( w.x ) )
);

function reverseBits( x, bits ) {

	let r = uint( 0 );
	for ( let b = 0; b < bits; b ++ ) r = r.bitOr( x.shiftRight( b ).bitAnd( 1 ).shiftLeft( bits - 1 - b ) );
	return r;

}

function createTexture( size, name ) {

	const t = new StorageTexture( size, size );
	t.type = HalfFloatType;
	t.format = RGBAFormat;
	t.wrapS = t.wrapT = RepeatWrapping;
	t.magFilter = LinearFilter;
	t.minFilter = LinearMipmapLinearFilter;
	t.generateMipmaps = true; // updated after each compute that writes the texture
	t.anisotropy = 8;
	t.name = name;

	return t;

}

/**
 * FFT ocean waves in cascades (Tessendorf 2001). Per frame:
 *
 * 1. rows: the spectrum evolves in time as it is loaded, then an inverse FFT runs
 *    along each row in workgroup memory (one workgroup per row, of all cascades);
 * 2. columns: the same down each column;
 * 3. assemble: displacement, slope moments and whitecap foam per cascade, and the
 *    caustics of the finest one.
 *
 * Eight real fields are transformed as four complex ones: ( Dx + i Dz, Dy + i Jxz )
 * and ( Sx + i Sz, Jxx + i Jzz ).
 */
class OceanWaves {

	constructor( { size = 256, patches = [ 397, 61.3, 9.7 ], fetch = 100000 } = {} ) {

		this.size = size;
		this.bits = Math.log2( size );
		this.patches = patches;
		this.fetch = fetch;

		const count = patches.length;

		this.bands = patches.map( ( patch, i ) => ( {
			patch,
			texel: patch / size,
			kMin: 0,
			kMax: i === count - 1 ? Math.PI * size / patch : TWO_PI / patches[ i + 1 ] * BAND_SPLIT
		} ) );

		for ( let i = 1; i < count; i ++ ) this.bands[ i ].kMin = this.bands[ i - 1 ].kMax;

		this.time = uniform( 0 );
		this.choppiness = uniform( 1 );
		this.sea = uniform( new Vector4( 0, 0.01, 1, 1 ) ); // wind angle, alpha, peak frequency, -
		this.foamDecay = uniform( 0.98 );
		this.foamThreshold = uniform( 0.4 );
		this.whitecaps = 0.5; // 0..1, how easily the crests break

		/**
		 * Mean square slope of the ripples below the finest cascade, x and z axes ( Cox and Munk 1954 minus the resolved spectrum ).
		 *
		 * @type {UniformNode<vec2>}
		 */
		this.residualVariance = uniform( new Vector2( 0.002, 0.002 ) );

		/**
		 * Significant wave height of the sea state, metres ( 4 times the standard deviation of the height ).
		 *
		 * @type {UniformNode<float>}
		 */
		this.significantHeight = uniform( 1 );

		const texels = count * size * size;
		this._h0 = instancedArray( texels, 'vec4' ).setName( 'oceanWaves_h0' );
		this._a = instancedArray( texels, 'vec4' ).setName( 'oceanWaves_a' );
		this._b = instancedArray( texels, 'vec4' ).setName( 'oceanWaves_b' );
		this._foam = instancedArray( texels, 'float' ).setName( 'oceanWaves_foam' );

		this.displacementTextures = patches.map( ( p, i ) => createTexture( size, `OceanWaves.displacement${ i }` ) );
		this.slopeTextures = patches.map( ( p, i ) => createTexture( size, `OceanWaves.slopes${ i }` ) );
		this.causticsTexture = createTexture( size, 'OceanWaves.caustics' );
		this.foamPatternTexture = createTexture( 256, 'OceanWaves.foamPattern' );

		this._displacement = this.displacementTextures.map( ( t ) => texture( t ) );
		this._slopes = this.slopeTextures.map( ( t ) => texture( t ) );
		this._caustics = texture( this.causticsTexture );
		this._foamPattern = texture( this.foamPatternTexture );

		this._spectrumCompute = this._createSpectrum();
		this._rowCompute = this._createTransform( false );
		this._columnCompute = this._createTransform( true );
		this._assembleCompute = patches.map( ( p, i ) => this._createAssemble( i ) );
		this._foamPatternCompute = createFoamPattern( this.foamPatternTexture );

		this._state = { windSpeed: - 1, windDirection: 0 };
		this._needsSpectrum = true;
		this._needsFoamPattern = true;

	}

	/**
	 * @param {number} windSpeed - m/s.
	 * @param {number} windDirection - radians.
	 */
	setSeaState( windSpeed, windDirection ) {

		const state = this._state;
		const turn = Math.abs( Math.atan2( Math.sin( windDirection - state.windDirection ), Math.cos( windDirection - state.windDirection ) ) );

		if ( Math.abs( windSpeed - state.windSpeed ) < 0.01 && turn < 0.005 ) return;

		state.windSpeed = windSpeed;
		state.windDirection = windDirection;

		const { alpha, peak } = jonswapParameters( windSpeed, this.fetch );
		this.sea.value.set( windDirection, alpha, peak, 0 );

		// Bruneton 2010: the slopes no cascade resolves come from the Cox and Munk total
		let height = 0, resolved = 0;

		for ( const band of this.bands ) {

			const s = bandStatistics( windSpeed, this.fetch, Math.max( band.kMin, TWO_PI / band.patch ), band.kMax );
			height += s.height;
			resolved += s.slope;

		}

		// Cox and Munk 1954, clean surface: upwind 0.00316 U, crosswind 0.003 + 0.00192 U
		const upwind = Math.max( 0.00316 * windSpeed - resolved * 0.5, 4e-4 );
		const crosswind = Math.max( 0.003 + 0.00192 * windSpeed - resolved * 0.5, 4e-4 );
		const c = Math.cos( windDirection ), s = Math.sin( windDirection );
		this.residualVariance.value.set( upwind * c * c + crosswind * s * s, upwind * s * s + crosswind * c * c );
		this.significantHeight.value = 4 * Math.sqrt( height );

		this._needsSpectrum = true;

	}

	_perCascade( cascade, values ) {

		let node = float( values[ values.length - 1 ] );
		for ( let i = values.length - 2; i >= 0; i -- ) node = select( cascade.equal( i ), float( values[ i ] ), node );
		return node;

	}

	_wavenumber( index ) {

		const n = this.size;
		return float( index ).sub( select( index.greaterThanEqual( uint( n / 2 ) ), float( n ), float( 0 ) ) );

	}

	_createSpectrum() {

		const { size, bands, sea } = this;
		const n2 = size * size;

		return Fn( () => {

			const cascade = instanceIndex.div( n2 ).toVar();
			const local = instanceIndex.mod( n2 );
			const x = local.mod( size ).toVar(), z = local.div( size ).toVar();

			const dk = this._perCascade( cascade, bands.map( ( b ) => TWO_PI / b.patch ) ).toVar();
			const kMin = this._perCascade( cascade, bands.map( ( b ) => b.kMin ) ).toVar();
			const kMax = this._perCascade( cascade, bands.map( ( b ) => b.kMax ) ).toVar();

			const kx = this._wavenumber( x ).mul( dk ).toVar(), kz = this._wavenumber( z ).mul( dk ).toVar();
			const mx = uint( size ).sub( x ).mod( size ), mz = uint( size ).sub( z ).mod( size );
			const base = cascade.mul( n2 );

			// h0( k ) and the conjugate of h0( - k ), so the field stays real
			const h = gaussian( base.add( z.mul( size ) ).add( x ) ).mul( waveAmplitude( kx, kz, dk, kMin, kMax, sea ) );
			const hm = gaussian( base.add( mz.mul( size ) ).add( mx ) ).mul( waveAmplitude( kx.negate(), kz.negate(), dk, kMin, kMax, sea ) );

			this._h0.element( instanceIndex ).assign( vec4( h, hm.x, hm.y.negate() ) );

		} )().compute( bands.length * n2, [ 64 ] ).setName( 'OceanWaves spectrum' );

	}

	/** ω( k ) in deep water, rounded to a multiple of OMEGA_STEP so the clock loops. */
	_dispersion( k ) {

		return round( sqrt( k.mul( G ) ).div( OMEGA_STEP ) ).mul( OMEGA_STEP );

	}

	/**
	 * Inverse FFT along the rows (with the time evolution on load) or the columns:
	 * one workgroup per line, radix 2 in workgroup memory.
	 *
	 * @private
	 */
	_createTransform( columns ) {

		const { size, bits, bands, time } = this;
		const n2 = size * size, half = size / 2;
		const sharedA = workgroupArray( 'vec4', size );
		const sharedB = workgroupArray( 'vec4', size );

		return Fn( () => {

			const line = workgroupId.x.toVar();
			const cascade = line.div( size ).toVar();
			const row = line.mod( size ).toVar();
			const j = invocationLocalIndex.toVar();
			const base = cascade.mul( n2 ).toVar();

			const indexOf = ( i ) => columns ? base.add( i.mul( size ) ).add( row ) : base.add( row.mul( size ) ).add( i );

			const load = ( i ) => {

				const index = indexOf( i ).toVar();
				const slot = reverseBits( i, bits );

				if ( columns ) {

					sharedA.element( slot ).assign( this._a.element( index ) );
					sharedB.element( slot ).assign( this._b.element( index ) );
					return;

				}

				// h( k, t ) = h0( k ) e^iωt + conj( h0( -k ) ) e^-iωt, then its derivatives ( Tessendorf 2001 )
				const dk = this._perCascade( cascade, bands.map( ( b ) => TWO_PI / b.patch ) );
				const kx = this._wavenumber( i ).mul( dk ).toVar(), kz = this._wavenumber( row ).mul( dk ).toVar();
				const k = max( sqrt( kx.mul( kx ).add( kz.mul( kz ) ) ), 1e-6 ).toVar();
				const phase = this._dispersion( k ).mul( time ).toVar();
				const e = vec2( cos( phase ), sin( phase ) ).toVar();
				const spectrum = this._h0.element( index ).toVar();
				const h = cmul( spectrum.xy, e ).add( cmul( spectrum.zw, vec2( e.x, e.y.negate() ) ) ).toVar();
				const ih = vec2( h.y.negate(), h.x ).toVar();

				// choppy displacement i k / | k | h: Tessendorf's - i k / | k | with a negative lambda, the sign
				// that sharpens the crests as Gerstner waves do
				const dx = ih.mul( kx.div( k ) ), dz = ih.mul( kz.div( k ) );
				const sx = ih.mul( kx ), sz = ih.mul( kz ); // slopes, i k h
				const jxx = h.mul( kx.mul( kx ).div( k ).negate() ), jzz = h.mul( kz.mul( kz ).div( k ).negate() ); // d( Dx ) / dx, d( Dz ) / dz
				const jxz = h.mul( kx.mul( kz ).div( k ).negate() ); // d( Dx ) / dz

				// two real fields in one complex one: a + i b
				const pack = ( a, b ) => vec2( a.x.sub( b.y ), a.y.add( b.x ) );

				sharedA.element( slot ).assign( vec4( pack( dx, dz ), pack( h, jxz ) ) );
				sharedB.element( slot ).assign( vec4( pack( sx, sz ), pack( jxx, jzz ) ) );

			};

			load( j );
			load( j.add( half ) );
			workgroupBarrier();

			for ( let stage = 0; stage < bits; stage ++ ) {

				const span = 1 << stage;
				const group = j.shiftRight( stage );
				const position = j.bitAnd( span - 1 ).toVar();
				const i0 = group.mul( span * 2 ).add( position ).toVar();
				const i1 = i0.add( span ).toVar();
				const angle = float( position ).mul( Math.PI / span );
				const w = vec2( cos( angle ), sin( angle ) ).toVar(); // inverse transform: e^+i

				const a0 = sharedA.element( i0 ).toVar(), a1 = cmul2( sharedA.element( i1 ), w ).toVar();
				const b0 = sharedB.element( i0 ).toVar(), b1 = cmul2( sharedB.element( i1 ), w ).toVar();
				sharedA.element( i0 ).assign( a0.add( a1 ) );
				sharedA.element( i1 ).assign( a0.sub( a1 ) );
				sharedB.element( i0 ).assign( b0.add( b1 ) );
				sharedB.element( i1 ).assign( b0.sub( b1 ) );

				workgroupBarrier();

			}

			for ( const i of [ j, j.add( half ) ] ) {

				const index = indexOf( i ).toVar();
				this._a.element( index ).assign( sharedA.element( i ) );
				this._b.element( index ).assign( sharedB.element( i ) );

			}

		} )().compute( bands.length * size * half, [ half ] ).setName( columns ? 'OceanWaves FFT columns' : 'OceanWaves FFT rows' );

	}

	_createAssemble( cascade ) {

		const { size, bands, choppiness, foamDecay, foamThreshold } = this;
		const n2 = size * size;
		const displacement = this.displacementTextures[ cascade ];
		const slopes = this.slopeTextures[ cascade ];
		const withCaustics = cascade === bands.length - 1;
		const texel = bands[ cascade ].texel;

		return Fn( () => {

			const x = instanceIndex.mod( size ).toVar(), z = instanceIndex.div( size ).toVar();
			const index = instanceIndex.add( cascade * n2 ).toVar();
			const a = this._a.element( index ).toVar(), b = this._b.element( index ).toVar();

			// a = ( Dx, Dz, Dy, Jxz ), b = ( Sx, Sz, Jxx, Jzz )
			const lambda = choppiness;
			const jxx = b.z.mul( lambda ).toVar(), jzz = b.w.mul( lambda ).toVar(), jxz = a.w.mul( lambda ).toVar();
			const jacobian = jxx.add( 1 ).mul( jzz.add( 1 ) ).sub( jxz.mul( jxz ) );

			// whitecaps where the surface folds ( J < threshold ); they linger and fade
			const fresh = clamp( foamThreshold.sub( jacobian ).mul( 2 ), 0, 1 );
			const persistent = max( this._foam.element( index ).mul( foamDecay ), fresh ).toVar();
			this._foam.element( index ).assign( persistent );

			// slopes of the displaced surface: the choppy waves compress the crests
			const slope = vec2( b.x.div( jxx.add( 1 ).max( 0.2 ) ), b.y.div( jzz.add( 1 ).max( 0.2 ) ) ).toVar();

			const p = uvec2( x, z );
			textureStore( displacement, p, vec4( a.x.mul( lambda ), a.z, a.y.mul( lambda ), persistent ) );
			textureStore( slopes, p, vec4( slope, slope.mul( slope ) ) );

			if ( withCaustics ) {

				// the light a wave focuses at depth D, for a sun overhead: the ratio of the area
				// of a beam at the surface to its area on the floor, 1 / det( I + D ( 1 - 1 / n ) H ),
				// H the Hessian of the height by central differences of the slopes
				const at = ( dx, dz ) => this._b.element( uint( cascade * n2 ).add( z.add( size + dz ).mod( size ).mul( size ) ).add( x.add( size + dx ).mod( size ) ) );
				const r = CAUSTIC_STENCIL;
				const step = 2 * r * texel;
				const hxx = at( r, 0 ).x.sub( at( - r, 0 ).x ).div( step ).toVar();
				const hzz = at( 0, r ).y.sub( at( 0, - r ).y ).div( step ).toVar();
				const hxz = at( 0, r ).x.sub( at( 0, - r ).x ).add( at( r, 0 ).y.sub( at( - r, 0 ).y ) ).div( step * 2 ).toVar();

				const focus = ( depth ) => {

					const s = depth * ( 1 - 1 / IOR );
					const det = hxx.mul( s ).add( 1 ).mul( hzz.mul( s ).add( 1 ) ).sub( hxz.mul( hxz ).mul( s * s ) );
					return min( float( 1 ).div( max( abs( det ), 0.1 ) ), 6 );

				};

				textureStore( this.causticsTexture, p, vec4( focus( CAUSTIC_DEPTHS[ 0 ] ), focus( CAUSTIC_DEPTHS[ 1 ] ), 0, 1 ) );

			}

		} )().compute( n2, [ 64 ] ).setName( `OceanWaves assemble ${ cascade }` );

	}

	// ------------------------------------------------------------------ sampling

	_uv( i, xz ) {

		return xz.div( this.patches[ i ] );

	}

	/**
	 * Displacement of the surface at a world xz, filtered for a mesh cell.
	 *
	 * @param {Node<vec2>} xz - World xz.
	 * @param {Node<float>} cell - Mesh cell size, metres.
	 * @return {Node<vec3>}
	 */
	displacementAt( xz, cell ) {

		let sum = vec3( 0 );

		for ( let i = 0; i < this.patches.length; i ++ ) {

			const lod = max( log2( cell.div( this.bands[ i ].texel ) ), 0 );
			sum = sum.add( this._displacement[ i ].sample( this._uv( i, xz ) ).level( lod ).xyz );

		}

		return sum;

	}

	/**
	 * Mean slopes ( xy ) and their variance ( zw ) over the pixel footprint ( LEAN mapping ).
	 *
	 * @param {Node<vec2>} xz - World xz.
	 * @return {Node<vec4>}
	 */
	slopeMomentsAt( xz ) {

		const mean = vec2( 0 ).toVar(), variance = vec2( 0 ).toVar();

		for ( let i = 0; i < this.patches.length; i ++ ) {

			const m = this._slopes[ i ].sample( this._uv( i, xz ) ).toVar();
			mean.addAssign( m.xy );
			variance.addAssign( m.zw.sub( m.xy.mul( m.xy ) ).max( 0 ) );

		}

		return vec4( mean, variance );

	}

	/**
	 * Whitecap foam at a world xz, 0..1.
	 *
	 * @param {Node<vec2>} xz - World xz.
	 * @return {Node<float>}
	 */
	foamAt( xz ) {

		let sum = float( 0 );
		const weights = [ 0.6, 1, 0.5 ];

		for ( let i = 0; i < this.patches.length; i ++ ) {

			sum = sum.add( this._displacement[ i ].sample( this._uv( i, xz ) ).w.mul( weights[ Math.min( i, 2 ) ] ) );

		}

		return sum;

	}

	/** A tileable bubble pattern, r = whitecaps, g = shore foam. */
	foamPatternAt( xz ) {

		return vec2( this._foamPattern.sample( xz.div( 4.7 ) ).r, this._foamPattern.sample( xz.div( 2.3 ).add( 0.37 ) ).g );

	}

	/**
	 * Light focusing of the waves at a point of the floor at a depth, relative to the
	 * mean ( about 1 on average ).
	 *
	 * @param {Node<vec2>} xz - World xz where the sun ray crossed the surface.
	 * @param {Node<float>} depth - Metres.
	 * @return {Node<float>}
	 */
	causticsAt( xz, depth ) {

		const last = this.patches.length - 1;
		// deeper, the lines widen and blur
		const c = this._caustics.sample( this._uv( last, xz ) ).bias( log2( depth.add( 1 ) ).mul( 0.75 ) );
		const t = clamp( log2( depth.div( CAUSTIC_DEPTHS[ 0 ] ) ).div( Math.log2( CAUSTIC_DEPTHS[ 1 ] / CAUSTIC_DEPTHS[ 0 ] ) ), 0, 1 );

		return mix( c.r, c.g, t ).mul( smoothstep( 25, 8, depth ) ).add( smoothstep( 8, 25, depth ) );

	}

	// ------------------------------------------------------------------ update

	update( renderer, delta ) {

		if ( this._needsFoamPattern ) {

			renderer.compute( this._foamPatternCompute );
			this._needsFoamPattern = false;

		}

		if ( this._needsSpectrum ) {

			renderer.compute( this._spectrumCompute );
			this._needsSpectrum = false;

		}

		this.time.value = ( this.time.value + delta ) % 256;
		this.foamDecay.value = Math.exp( - Math.max( delta, 0 ) / 2.5 );
		this.foamThreshold.value = 0.15 + 0.6 * this.whitecaps;

		renderer.compute( this._rowCompute );
		renderer.compute( this._columnCompute );
		for ( const node of this._assembleCompute ) renderer.compute( node );

	}

	dispose() {

		for ( const t of [ ...this.displacementTextures, ...this.slopeTextures, this.causticsTexture, this.foamPatternTexture ] ) t.dispose();
		for ( const node of [ this._spectrumCompute, this._rowCompute, this._columnCompute, this._foamPatternCompute, ...this._assembleCompute ] ) node.dispose();

	}

}

/** Tileable bubbles: inverted Worley noise in two octaves, computed once. */
function createFoamPattern( target ) {

	const SIZE = 256;

	const cellNoise = ( p, cells, salt ) => {

		const q = p.mul( cells ).toVar();
		const cell = floor( q ).toVar(), f = fract( q ).toVar();
		const nearest = float( 8 ).toVar();

		for ( let j = - 1; j <= 1; j ++ ) {

			for ( let i = - 1; i <= 1; i ++ ) {

				const c = cell.add( vec2( i + cells, j + cells ) ).mod( cells ); // non-negative before the modulo
				const seed = uint( c.x ).add( uint( c.y ).mul( 4099 ) ).add( uint( salt ) );
				const point = vec2( random( seed ), random( seed.add( uint( 7919 ) ) ) );
				const d = vec2( i, j ).add( point ).sub( f );
				nearest.assign( min( nearest, dot( d, d ) ) );

			}

		}

		return sqrt( nearest );

	};

	return Fn( () => {

		const x = instanceIndex.mod( SIZE ), y = instanceIndex.div( SIZE );
		const p = vec2( x, y ).add( 0.5 ).div( SIZE ).toVar();

		const large = cellNoise( p, 12, 11 ), small = cellNoise( p, 31, 23 );
		const caps = smoothstep( 0.15, 0.6, large ).mul( 0.6 ).add( smoothstep( 0.1, 0.45, small ).mul( 0.4 ) );
		const lace = smoothstep( 0.2, 0.55, cellNoise( p, 18, 37 ) ).mul( 0.5 ).add( smoothstep( 0.05, 0.4, cellNoise( p, 47, 41 ) ).mul( 0.5 ) );

		textureStore( target, uvec2( x, y ), vec4( caps, lace, 0, 1 ) );

	} )().compute( SIZE * SIZE, [ 64 ] ).setName( 'OceanWaves foam pattern' );

}

/**
 * Concentric levels of a square grid of `resolution` cells, each twice as coarse as
 * the previous one and without the part the previous one covers (overlapping it by
 * a cell, which hides the offset of the snapping). Position: x, z = vertex in cells
 * from the centre, y = level.
 */
function createClipmapGeometry( resolution, levels ) {

	const half = resolution / 2;
	const hole = resolution / 4 - 1;
	const positions = [];
	const indices = [];
	let vertex = 0;

	for ( let level = 0; level < levels; level ++ ) {

		const first = vertex;

		for ( let z = - half; z <= half; z ++ ) {

			for ( let x = - half; x <= half; x ++ ) {

				positions.push( x, level, z );
				vertex ++;

			}

		}

		const row = resolution + 1;

		for ( let z = 0; z < resolution; z ++ ) {

			for ( let x = 0; x < resolution; x ++ ) {

				const cx = x - half + 0.5, cz = z - half + 0.5;
				if ( level > 0 && Math.abs( cx ) < hole && Math.abs( cz ) < hole ) continue;

				const a = first + z * row + x, b = a + 1, c = a + row, d = c + 1;
				indices.push( a, c, b, b, c, d );

			}

		}

	}

	const geometry = new BufferGeometry();
	geometry.setAttribute( 'position', new BufferAttribute( new Float32Array( positions ), 3 ) );
	geometry.setIndex( indices );

	return geometry;

}

export { OceanMesh, OceanWaves };
