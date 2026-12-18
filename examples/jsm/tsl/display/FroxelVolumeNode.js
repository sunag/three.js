import { BufferGeometry, DoubleSide, Float32BufferAttribute, HalfFloatType, LightingModel, Matrix4, Mesh, Node, NodeMaterial, NodeUpdateType, NoBlending, RenderTarget, RendererUtils, Storage3DTexture, Vector2, Vector3 } from 'three/webgpu';
import { BasicPointShadowFilter, BasicShadowFilter, Fn, Loop, VSMShadowFilter, cameraProjectionMatrixInverse, cameraViewMatrix, cameraWorldMatrix, diffuseColor, exp, float, floor, getViewPosition, int, ivec2, ivec3, mix, perspectiveDepthToViewZ, positionGeometry, reference, screenCoordinate, screenUV, sqrt, texture, texture3D, textureStore, uniform, vec2, vec3, vec4, instanceIndex } from 'three/tsl';

const _size = /*@__PURE__*/ new Vector2();

let _rendererState;

// Only point and spot lights are scattered, the others would be evaluated in every froxel for nothing.

const isScatteredLight = ( lightNode ) => lightNode.isAnalyticLightNode === true && lightNode.light.distance !== undefined;

// Henyey-Greenstein phase function, normalized so that isotropic scattering ( g = 0 ) returns 1.

const henyeyGreenstein = /*@__PURE__*/ Fn( ( [ cosTheta, g ] ) => {

	const g2 = g.mul( g );

	return g2.oneMinus().div( g2.add( 1 ).sub( g.mul( 2 ).mul( cosTheta ) ).pow( 1.5 ) );

}, { cosTheta: 'float', g: 'float', return: 'float' } );

// A single shadow sample per froxel; the jitter and the history smooth it.

const froxelShadowFilter = /*@__PURE__*/ Fn( ( { depthTexture, shadowCoord, depthLayer, bd3D, dp } ) => {

	if ( bd3D ) return BasicPointShadowFilter( { depthTexture, bd3D, dp } );

	const filterFn = depthTexture.isDepthTexture ? BasicShadowFilter : VSMShadowFilter;

	return filterFn( { depthTexture, shadowCoord, depthLayer } );

} );

function halton( index, base ) {

	let fraction = 1, result = 0;

	while ( index > 0 ) {

		fraction /= base;
		result += fraction * ( index % base );
		index = Math.floor( index / base );

	}

	return result;

}

/**
 * Evaluates the light and the density of the medium at the center of a froxel.
 *
 * @private
 * @augments LightingModel
 */
class FroxelLightingModel extends LightingModel {

	constructor() {

		super();

		this._incomingLight = null;
		this._anisotropy = null;
		this._viewDirection = null;

	}

	start( builder ) {

		const { material } = builder;
		const { volume, positionRayNode } = material;

		const positionViewRay = cameraViewMatrix.mul( vec4( positionRayNode, 1 ) ).xyz.toVar();

		builder.context.positionWorld = positionRayNode;
		builder.context.shadowPositionWorld = positionRayNode;
		builder.context.shadowFilter = froxelShadowFilter;
		builder.context.positionView = positionViewRay;

		if ( volume.scatteringAnisotropyNode !== null ) {

			this._anisotropy = float( volume.scatteringAnisotropyNode ).clamp( - 0.99, 0.99 );
			this._viewDirection = positionViewRay.normalize();

		}

		this._incomingLight = vec3( 0 ).toVar( 'froxelIncomingLight' );

		const lightNodes = builder.lightsNode.getLightNodes( builder ).filter( isScatteredLight );

		builder.lightsNode.setupLights( builder, lightNodes );

	}

	direct( { lightColor, lightDirection } ) {

		// the color of the light already includes its shadow

		let directLight = lightColor.xyz;

		if ( this._anisotropy !== null ) {

			directLight = directLight.mul( henyeyGreenstein( lightDirection.dot( this._viewDirection ), this._anisotropy ) );

		}

		this._incomingLight.addAssign( directLight );

	}

	finish( builder ) {

		const { volume, positionRayNode: positionRay } = builder.material;

		// the same units as VolumeNodeMaterial, so that both accept the same scattering functions

		const density = vec3( volume.scatteringNode ? volume.scatteringNode( { positionRay } ) : 1 ).mul( 0.01 ).toVar();

		const inScattering = this._incomingLight.mul( density ).toVar();

		if ( volume.scatteringEmissiveNode !== null ) {

			inScattering.addAssign( volume.scatteringEmissiveNode( { positionRay } ).mul( 0.01 ) );

		}

		const extinction = density.dot( vec3( 1 / 3 ) );

		const result = volume._blendHistory( vec4( inScattering, extinction ), positionRay );

		builder.context.outgoingLight.assign( result.rgb );
		diffuseColor.a.assign( result.a );

	}

}

/**
 * Renders the in-scattering and the extinction of every froxel into the slices of an atlas.
 *
 * @private
 * @augments NodeMaterial
 */
class FroxelInjectionMaterial extends NodeMaterial {

	constructor( volume ) {

		super();

		this.name = 'FroxelVolume.Injection';

		this.volume = volume;
		this.positionRayNode = null;

		this.lights = true;
		this.fog = false;

		// keep the extinction in the alpha channel
		this.transparent = true;
		this.blending = NoBlending;

		this.depthTest = false;
		this.depthWrite = false;
		this.side = DoubleSide;

		this.vertexNode = vec4( positionGeometry.xy, 0, 1 );

	}

	setupMaterialLightings() {

		return []; // no environment, light maps or ambient occlusion

	}

	setupLighting( builder ) {

		this.positionRayNode = this.volume._setupFroxelPosition().toVar( 'froxelPosition' );

		return super.setupLighting( builder );

	}

	setupLightingModel() {

		return new FroxelLightingModel();

	}

}

/**
 * Volumetric scattering in a grid of froxels, the cells of the view frustum, as described in
 * "Physically Based and Unified Volumetric Rendering in Frostbite" (Hillaire, SIGGRAPH 2015).
 *
 * The light and the density of the medium are evaluated once per froxel, the result is integrated
 * front to back along the view direction and every pixel reads it at the depth of the scene with a
 * single texture fetch. Unlike raymarching per pixel, the cost depends on the size of the grid, not
 * on the resolution or on the length of the rays. The samples are jittered inside their froxel and
 * accumulated over the frames with reprojection.
 *
 * The node returns the light scattered towards the camera in `rgb` and the transmittance in `a`, to
 * compose with the color of the scene as `color.rgb * volume.a + volume.rgb`.
 *
 * Point and spot lights are scattered, with their shadows. The froxels are rendered as part of the
 * scene, with the lights the camera sees.
 *
 * ```js
 * const volume = froxelVolume( scene, camera, scenePass.getTextureNode( 'depth' ) );
 * volume.scatteringNode = Fn( ( { positionRay } ) => density( positionRay ) );
 *
 * const color = scenePass.getTextureNode();
 * renderPipeline.outputNode = vec4( color.rgb.mul( volume.a ).add( volume.rgb ), color.a );
 * ```
 *
 * WebGPU only, the integration runs in a compute shader.
 *
 * @augments Node
 * @three_import import { froxelVolume } from 'three/addons/tsl/display/FroxelVolumeNode.js';
 */
class FroxelVolumeNode extends Node {

	static get type() {

		return 'FroxelVolumeNode';

	}

	/**
	 * Constructs a new froxel volume node.
	 *
	 * @param {Scene} scene - The scene with the lights to scatter.
	 * @param {PerspectiveCamera} camera - The camera.
	 * @param {TextureNode} depthNode - The depth of the scene, where the light stops scattering.
	 * @param {Object} [options={}] - The options.
	 * @param {number} [options.depthSlices=64] - The number of slices of the grid along the view direction.
	 * @param {number} [options.froxelSize=8] - The size of a froxel on the screen, in pixels of the drawing buffer.
	 */
	constructor( scene, camera, depthNode, { depthSlices = 64, froxelSize = 8 } = {} ) {

		super( 'vec4' );

		this.isFroxelVolumeNode = true;

		/**
		 * The scene with the lights to scatter.
		 *
		 * @type {Scene}
		 */
		this.scene = scene;

		/**
		 * The camera.
		 *
		 * @type {PerspectiveCamera}
		 */
		this.camera = camera;

		/**
		 * The depth of the scene.
		 *
		 * @type {TextureNode}
		 */
		this.depthNode = depthNode;

		/**
		 * The number of slices of the grid along the view direction.
		 *
		 * @type {number}
		 * @readonly
		 */
		this.depthSlices = depthSlices;

		/**
		 * The size of a froxel on the screen, in pixels of the drawing buffer.
		 *
		 * @type {number}
		 */
		this.froxelSize = froxelSize;

		/**
		 * Function that returns the density of the medium. It receives `{ positionRay }`, a
		 * position in world space, like {@link VolumeNodeMaterial#scatteringNode}.
		 *
		 * @type {?(Function|FunctionNode)}
		 * @default null
		 */
		this.scatteringNode = null;

		/**
		 * Function that returns the light emitted by the medium. It receives `{ positionRay }`.
		 *
		 * @type {?(Function|FunctionNode)}
		 * @default null
		 */
		this.scatteringEmissiveNode = null;

		/**
		 * How much light is scattered forward or backward, in the range `[-1,1]`.
		 *
		 * @type {?Node<float>}
		 * @default null
		 */
		this.scatteringAnisotropyNode = null;

		/**
		 * The distance from the camera, along the view direction, where the grid ends. The
		 * slices are closer together near the camera.
		 *
		 * @type {UniformNode<float>}
		 * @default 50
		 */
		this.far = uniform( 50 );

		/**
		 * How much of the previous frames is kept in every frame, in the range `[0,1)`.
		 *
		 * @type {UniformNode<float>}
		 * @default 0.9
		 */
		this.temporalBlend = uniform( 0.9 );

		/**
		 * The update type of the node.
		 *
		 * @type {string}
		 * @default 'frame'
		 */
		this.updateBeforeType = NodeUpdateType.FRAME;

		// grid

		this._columns = Math.ceil( Math.sqrt( depthSlices ) );
		this._rows = Math.ceil( depthSlices / this._columns );

		this._resolution = uniform( new Vector2( 1, 1 ) ); // froxels in a slice
		this._width = uniform( 1, 'int' );
		this._height = uniform( 1, 'int' );
		this._atlasSize = uniform( new Vector2( 1, 1 ) );

		// temporal

		this._frame = 0;
		this._jitter = uniform( new Vector3() );
		this._historyWeight = uniform( 0 );
		this._previousViewProjection = uniform( new Matrix4() );

		// camera, for the passes that are not rendered from it

		this._cameraProjectionMatrixInverse = uniform( camera.projectionMatrixInverse );
		this._cameraNear = reference( 'near', 'float', camera );
		this._cameraFar = reference( 'far', 'float', camera );

		// targets

		const atlasOptions = { type: HalfFloatType, depthBuffer: false };

		this._atlas = new RenderTarget( 1, 1, atlasOptions );
		this._atlas.texture.name = 'FroxelVolume.Atlas';

		this._history = new RenderTarget( 1, 1, atlasOptions );
		this._history.texture.name = 'FroxelVolume.History';

		this._atlasNode = texture( this._atlas.texture );
		this._historyNode = texture( this._history.texture );

		this._volume = new Storage3DTexture( 1, 1, depthSlices );
		this._volume.type = HalfFloatType;
		this._volume.name = 'FroxelVolume.Integrated';

		// passes

		this._material = new FroxelInjectionMaterial( this );

		const geometry = new BufferGeometry();
		geometry.setAttribute( 'position', new Float32BufferAttribute( [ - 1, - 1, 0, 3, - 1, 0, - 1, 3, 0 ], 3 ) );

		this._mesh = new Mesh( geometry, this._material );
		this._mesh.name = 'FroxelVolume';
		this._mesh.frustumCulled = false;
		this._mesh.receiveShadow = true;

		this._integrateNode = null;

		// renders only the froxels when the scene is rendered for its lights

		this._renderer = null;

		this._renderObject = ( object, ...params ) => {

			if ( object === this._mesh ) this._renderer.renderObject( object, ...params );

		};

	}

	/**
	 * The depth along the view direction of a fraction of the grid, in the range `[0,1]`.
	 *
	 * @private
	 * @param {Node<float>} t - The fraction of the grid.
	 * @return {Node<float>} The depth.
	 */
	_sliceDepth( t ) {

		return t.mul( t ).mul( this.far );

	}

	/**
	 * The fraction of the grid at a depth along the view direction.
	 *
	 * @private
	 * @param {Node<float>} depth - The depth.
	 * @return {Node<float>} The fraction of the grid, in the range `[0,1]`.
	 */
	_sliceFraction( depth ) {

		return sqrt( depth.div( this.far ).clamp( 0, 1 ) );

	}

	/**
	 * The origin of a slice in the atlas, in texels.
	 *
	 * @private
	 * @param {Node<float>} slice - The index of the slice.
	 * @return {Node<vec2>} The origin.
	 */
	_tileOrigin( slice ) {

		const column = slice.mod( this._columns );
		const row = floor( slice.div( this._columns ) );

		return vec2( column, row ).mul( this._resolution );

	}

	/**
	 * Returns the world position of the jittered sample of the froxel rendered by the current
	 * fragment of the injection pass.
	 *
	 * @private
	 * @return {Node<vec3>} The position.
	 */
	_setupFroxelPosition() {

		const pixel = floor( screenCoordinate.xy );
		const tile = floor( pixel.div( this._resolution ) );
		const slice = tile.y.mul( this._columns ).add( tile.x );

		const froxelUV = pixel.sub( tile.mul( this._resolution ) ).add( this._jitter.xy ).div( this._resolution );
		const depth = this._sliceDepth( slice.add( this._jitter.z ).div( this.depthSlices ) );

		// the injection is rendered from the camera of the volume

		const direction = getViewPosition( froxelUV, float( 0.5 ), cameraProjectionMatrixInverse );
		const positionView = direction.mul( depth.div( direction.z.negate() ) );

		return cameraWorldMatrix.mul( vec4( positionView, 1 ) ).xyz;

	}

	/**
	 * Blends the froxel with the previous frames, reprojected.
	 *
	 * @private
	 * @param {Node<vec4>} current - The in-scattering and the extinction of the froxel.
	 * @param {Node<vec3>} positionRay - The position of the sample in world space.
	 * @return {Node<vec4>} The blended value.
	 */
	_blendHistory( current, positionRay ) {

		const slices = this.depthSlices;

		const clip = this._previousViewProjection.mul( vec4( positionRay, 1 ) );
		const ndc = clip.xy.div( clip.w );
		const previousUV = vec2( ndc.x.mul( 0.5 ).add( 0.5 ), ndc.y.mul( - 0.5 ).add( 0.5 ) );

		const slice = this._sliceFraction( clip.w ).mul( slices ).sub( 0.5 ).toVar();
		const slice0 = floor( slice.clamp( 0, slices - 1 ) );
		const slice1 = slice0.add( 1 ).min( slices - 1 );

		const texel = previousUV.mul( this._resolution ).clamp( vec2( 0.5 ), this._resolution.sub( 0.5 ) );
		const fetch = ( index ) => this._historyNode.sample( this._tileOrigin( index ).add( texel ).div( this._atlasSize ) ).level( 0 );

		const history = mix( fetch( slice0 ), fetch( slice1 ), slice.sub( slice0 ).clamp( 0, 1 ) );

		const inside = previousUV.greaterThanEqual( vec2( 0 ) ).all().and( previousUV.lessThanEqual( vec2( 1 ) ).all() ).and( clip.w.greaterThan( 0 ) ).and( slice.lessThan( slices - 0.5 ) );

		return mix( current, history, inside.select( this._historyWeight, 0 ) );

	}

	/**
	 * Integrates the froxels front to back, one thread per column of the grid.
	 *
	 * @private
	 * @return {ComputeNode} The compute node.
	 */
	_setupIntegration() {

		const slices = this.depthSlices;
		const columns = this._columns;

		return Fn( () => {

			const index = int( instanceIndex );
			const x = index.mod( this._width );
			const y = index.div( this._width );

			// the distance along the ray for a unit of depth along the view direction

			const froxelUV = vec2( x, y ).add( 0.5 ).div( this._resolution );
			const direction = getViewPosition( froxelUV, float( 0.5 ), this._cameraProjectionMatrixInverse );
			const rayScale = direction.length().div( direction.z.negate() ).toVar();

			const scattered = vec3( 0 ).toVar();
			const transmittance = float( 1 ).toVar();
			const depth = float( 0 ).toVar();

			Loop( slices, ( { i } ) => {

				const nextDepth = this._sliceDepth( float( i.add( 1 ) ).div( slices ) ).toVar();
				const thickness = nextDepth.sub( depth ).mul( rayScale ).toVar(); // before the depth moves on

				depth.assign( nextDepth );

				const tile = ivec2( i.mod( columns ), i.div( columns ) );
				const froxel = this._atlasNode.load( tile.mul( ivec2( this._width, this._height ) ).add( ivec2( x, y ) ) ).toVar();

				const opticalDepth = froxel.a.mul( thickness ).toVar();
				const falloff = exp( opticalDepth.negate() ).toVar();

				// the light scattered in the froxel, part of it absorbed before leaving it

				const light = froxel.rgb.mul( opticalDepth.greaterThan( 1e-4 ).select( falloff.oneMinus().div( froxel.a ), thickness ) );

				scattered.addAssign( light.mul( transmittance ) );
				transmittance.mulAssign( falloff );

				textureStore( this._volume, ivec3( x, y, i ), vec4( scattered, transmittance ) );

			} );

		} )().compute( 1 ).setName( 'FroxelVolume.Integration' );

	}

	/**
	 * Sets the size of the grid from the size of the drawing buffer.
	 *
	 * @param {number} width - The width of the drawing buffer.
	 * @param {number} height - The height of the drawing buffer.
	 */
	setSize( width, height ) {

		width = Math.max( 1, Math.ceil( width / this.froxelSize ) );
		height = Math.max( 1, Math.ceil( height / this.froxelSize ) );

		if ( this._width.value === width && this._height.value === height ) return;

		this._width.value = width;
		this._height.value = height;
		this._resolution.value.set( width, height );
		this._atlasSize.value.set( width * this._columns, height * this._rows );

		this._atlas.setSize( width * this._columns, height * this._rows );
		this._history.setSize( width * this._columns, height * this._rows );
		this._volume.setSize( width, height, this.depthSlices );

		if ( this._integrateNode !== null ) this._integrateNode.count = width * height;

		this._frame = 0; // the history is lost

	}

	updateBefore( frame ) {

		const { renderer } = frame;
		const { scene, camera } = this;

		renderer.getDrawingBufferSize( _size );
		this.setSize( _size.width, _size.height );

		if ( this._integrateNode === null ) {

			this._integrateNode = this._setupIntegration();
			this._integrateNode.count = this._width.value * this._height.value;

		}

		// the history is in the atlas of the previous frame

		const history = this._atlas;
		this._atlas = this._history;
		this._history = history;

		this._atlasNode.value = this._atlas.texture;
		this._historyNode.value = this._history.texture;
		this._historyWeight.value = this._frame > 0 ? this.temporalBlend.value : 0;

		const index = ( this._frame % 64 ) + 1;
		this._jitter.value.set( halton( index, 2 ), halton( index, 3 ), halton( index, 5 ) );

		// injection, rendered with the lights of the scene

		_rendererState = RendererUtils.resetRendererAndSceneState( renderer, scene, _rendererState );

		this._renderer = renderer;

		const currentRenderObjectFunction = renderer.getRenderObjectFunction();
		const currentMatrixWorldAutoUpdate = scene.matrixWorldAutoUpdate;

		this._mesh.layers.mask = camera.layers.mask;

		scene.add( this._mesh );
		scene.matrixWorldAutoUpdate = false;

		renderer.setRenderObjectFunction( this._renderObject );
		renderer.setRenderTarget( this._atlas );
		renderer.render( scene, camera );

		renderer.setRenderObjectFunction( currentRenderObjectFunction );

		scene.matrixWorldAutoUpdate = currentMatrixWorldAutoUpdate;
		scene.remove( this._mesh );

		RendererUtils.restoreRendererAndSceneState( renderer, scene, _rendererState );

		// integration

		renderer.compute( this._integrateNode );

		this._previousViewProjection.value.multiplyMatrices( camera.projectionMatrix, camera.matrixWorldInverse );
		this._frame ++;

	}

	setup() {

		const slices = this.depthSlices;

		const viewZ = perspectiveDepthToViewZ( this.depthNode.sample( screenUV ).r, this._cameraNear, this._cameraFar );

		// the integrated value at slice i is the one at its far end

		const slice = this._sliceFraction( viewZ.negate() ).mul( slices ).toVar();
		const w = slice.sub( 0.5 ).div( slices ).clamp( 0.5 / slices, 1 - 0.5 / slices );

		const volume = texture3D( this._volume, vec3( screenUV, w ) ).level( 0 );

		// in front of the first slice, from the camera

		const near = slice.min( 1 );

		return vec4( volume.rgb.mul( near ), mix( float( 1 ), volume.a, near ) );

	}

	/**
	 * Frees the GPU resources of the node.
	 */
	dispose() {

		this._atlas.dispose();
		this._history.dispose();
		this._volume.dispose();
		this._material.dispose();
		this._mesh.geometry.dispose();

	}

}

export default FroxelVolumeNode;

/**
 * TSL function for creating a froxel volume node.
 *
 * @tsl
 * @function
 * @param {Scene} scene - The scene with the lights to scatter.
 * @param {PerspectiveCamera} camera - The camera.
 * @param {TextureNode} depthNode - The depth of the scene.
 * @param {Object} [options] - The options, see {@link FroxelVolumeNode}.
 * @return {FroxelVolumeNode}
 */
export const froxelVolume = ( scene, camera, depthNode, options ) => new FroxelVolumeNode( scene, camera, depthNode, options );
