import {
	BackSide,
	Color,
	HalfFloatType,
	LinearFilter,
	Matrix4,
	Mesh,
	MeshBasicNodeMaterial,
	RGBAFormat,
	Scene,
	SphereGeometry,
	Storage3DTexture,
	StorageTexture,
	Vector3
} from 'three/webgpu';

import {
	Fn, If, Loop, abs, acos, cameraProjectionMatrix, clamp, cos, dot, exp, float, fwidth, instanceIndex, invocationLocalIndex, length, max, mix,
	normalWorldGeometry, normalize, output, positionView, pow, select, sin, smoothstep, sqrt, texture, texture3D, textureStore, uniform, uvec2, uvec3,
	vec2, vec3, vec4, workgroupArray, workgroupBarrier, workgroupId
} from 'three/tsl';

const PI = Math.PI;

const TRANSMITTANCE_SIZE = [ 256, 64 ];
const MULTI_SCATTERING_SIZE = 32;
const MULTI_SCATTERING_DIRECTIONS = 64; // 8 x 8, one invocation each
const SKY_VIEW_SIZE = [ 192, 108 ];
const AERIAL_PERSPECTIVE_SIZE = 32;
const PLANET_RADIUS_OFFSET = 0.01; // km

// [ Hillaire 2020, sample code ] maps [ 0, 1 ] to texel centres and back

const fromUnitToSubUvs = ( u, resolution ) => u.add( 0.5 / resolution ).mul( resolution / ( resolution + 1 ) );
const fromSubUvsToUnit = ( u, resolution ) => u.sub( 0.5 / resolution ).mul( resolution / ( resolution - 1 ) );

/**
 * Physically based sky and aerial perspective, after "A Scalable and Production
 * Ready Sky and Atmosphere Rendering Technique" (Hillaire 2020).
 *
 * Four look-up tables are computed on the GPU:
 *
 * - transmittance (256x64), in the parameterization of Bruneton 2017;
 * - multiple scattering (32x32): the infinite series of scattering orders of an
 *   isotropic medium, solved as a geometric series (equations 5 to 10 of the paper);
 * - sky-view (192x108): the sky around the observer, relative to the sun azimuth,
 *   with more texels toward the horizon;
 * - aerial perspective (32x32x32): luminance and transmittance in camera froxels,
 *   applied to every material through `scene.fogNode`.
 *
 * Differences with the reference implementation, all of them optimizations:
 *
 * - the transmittance and multiple scattering tables only update when the
 *   atmosphere parameters change, the sky-view and aerial perspective tables
 *   every frame;
 * - every pass is a compute shader; the multiple scattering pass runs one
 *   workgroup per texel and sums its 64 directions in workgroup memory, like the
 *   reference compute shader;
 * - rays are marched in the radial (r, mu, mu_s, nu) form of Bruneton 2017, so a
 *   sample costs one square root instead of 3D vector math;
 * - the aerial perspective volume is integrated front to back once per froxel
 *   column, writing each slice as the ray goes through it (as volumetric fog is,
 *   in Wronski 2014 and Hillaire 2015), instead of one ray per froxel: 32 times
 *   fewer rays for the same sample distribution, 2 samples per slice;
 * - the tables are computed for a sun illuminance of 1 and scaled when sampled,
 *   so changing the sun intensity costs nothing.
 *
 * Distances in the atmosphere are in kilometres; the scene unit is set with
 * `kilometersPerUnit` (metres by default).
 *
 * ```js
 * const atmosphere = new Atmosphere();
 * atmosphere.sunDirection.value.copy( sunDirection );
 *
 * scene.backgroundNode = atmosphere.skyNode;
 * scene.fogNode = atmosphere.aerialPerspectiveNode;
 *
 * // per frame, before rendering
 * atmosphere.update( renderer, camera );
 * ```
 *
 * References:
 * - Hillaire 2020, A Scalable and Production Ready Sky and Atmosphere Rendering Technique, EGSR.
 *   Reference implementation: https://github.com/sebh/UnrealEngineSkyAtmosphere (MIT).
 * - Bruneton 2017, Precomputed Atmospheric Scattering: a New Implementation.
 *   https://ebruneton.github.io/precomputed_atmospheric_scattering/ (BSD).
 * - Bruneton and Neyret 2008, Precomputed Atmospheric Scattering, EGSR.
 * - Wronski 2014, Volumetric Fog: Unified Compute Shader-Based Solution to Atmospheric Scattering, SIGGRAPH.
 * - Hillaire 2015, Towards Unified and Physically-Based Volumetric Lighting in Frostbite, SIGGRAPH.
 * - Hestroffer and Magnan 1998, Wavelength Dependency of the Solar Limb Darkening, A&A 333.
 *
 * @three_import import { Atmosphere } from 'three/addons/objects/Atmosphere.js';
 */
class Atmosphere {

	/**
	 * Constructs a new atmosphere. The defaults are the Earth of the reference implementation.
	 *
	 * @param {Object} [parameters] - The parameters.
	 * @param {number} [parameters.bottomRadius=6360] - Planet radius, km.
	 * @param {number} [parameters.topRadius=6460] - Radius of the top of the atmosphere, km.
	 * @param {number} [parameters.kilometersPerUnit=0.001] - Scene units to kilometres.
	 * @param {number} [parameters.groundAltitude=0] - Altitude of the scene origin above the planet surface, km.
	 * @param {number} [parameters.minSamples=4] - Fewest ray marching samples of the sky-view table.
	 * @param {number} [parameters.maxSamples=14] - Most ray marching samples of the sky-view table.
	 * @param {number} [parameters.kilometersPerSlice=4] - Depth of an aerial perspective slice at the far end.
	 */
	constructor( parameters = {} ) {

		const {
			bottomRadius = 6360,
			topRadius = 6460,
			kilometersPerUnit = 0.001,
			groundAltitude = 0,
			minSamples = 4,
			maxSamples = 14,
			kilometersPerSlice = 4
		} = parameters;

		/**
		 * Planet radius, km.
		 *
		 * @type {number}
		 * @readonly
		 */
		this.bottomRadius = bottomRadius;

		/**
		 * Radius of the top of the atmosphere, km.
		 *
		 * @type {number}
		 * @readonly
		 */
		this.topRadius = topRadius;

		/**
		 * Scene units to kilometres.
		 *
		 * @type {number}
		 */
		this.kilometersPerUnit = kilometersPerUnit;

		/**
		 * Altitude of the scene origin above the planet surface, km.
		 *
		 * @type {number}
		 */
		this.groundAltitude = groundAltitude;

		this.minSamples = minSamples;
		this.maxSamples = maxSamples;
		this.kilometersPerSlice = kilometersPerSlice;

		/**
		 * Unit vector toward the sun.
		 *
		 * @type {UniformNode<vec3>}
		 */
		this.sunDirection = uniform( new Vector3( 0, 1, 0 ) );

		/**
		 * Illuminance of the sun at the top of the atmosphere. The sky and the aerial
		 * perspective scale with it.
		 *
		 * @type {UniformNode<color>}
		 */
		this.sunIlluminance = uniform( new Color( 1, 1, 1 ) );

		/**
		 * Angular radius of the sun disc, radians.
		 *
		 * @type {UniformNode<float>}
		 */
		this.sunAngularRadius = uniform( 0.004675 );

		/**
		 * Rayleigh scattering coefficients, 1/km.
		 *
		 * @type {UniformNode<vec3>}
		 */
		this.rayleighScattering = uniform( new Vector3( 5.802e-3, 13.558e-3, 33.1e-3 ) );

		/**
		 * Rayleigh density scale height, km.
		 *
		 * @type {UniformNode<float>}
		 */
		this.rayleighScaleHeight = uniform( 8 );

		/**
		 * Mie scattering coefficient, 1/km.
		 *
		 * @type {UniformNode<float>}
		 */
		this.mieScattering = uniform( 3.996e-3 );

		/**
		 * Mie absorption coefficient, 1/km (the reference's extinction of 4.44e-3 minus its scattering).
		 *
		 * @type {UniformNode<float>}
		 */
		this.mieAbsorption = uniform( 0.444e-3 );

		/**
		 * Mie density scale height, km.
		 *
		 * @type {UniformNode<float>}
		 */
		this.mieScaleHeight = uniform( 1.2 );

		/**
		 * Asymmetry of the Mie phase function (Henyey-Greenstein).
		 *
		 * @type {UniformNode<float>}
		 */
		this.mieAnisotropy = uniform( 0.8 );

		/**
		 * Ozone absorption coefficients at the peak of the layer (25 km), 1/km.
		 *
		 * @type {UniformNode<vec3>}
		 */
		this.ozoneAbsorption = uniform( new Vector3( 0.65e-3, 1.881e-3, 0.085e-3 ) );

		/**
		 * Average albedo of the planet surface, for the light it bounces into the sky.
		 *
		 * @type {UniformNode<color>}
		 */
		this.groundAlbedo = uniform( new Color( 0.3, 0.3, 0.3 ) );

		// per frame

		this._viewHeight = uniform( bottomRadius + groundAltitude + 0.001 );
		this._inverseProjection = uniform( new Matrix4() );
		this._cameraWorld = uniform( new Matrix4() );

		// tables

		this.transmittanceTexture = createTexture( ...TRANSMITTANCE_SIZE, 'Atmosphere.transmittance' );
		this.multiScatteringTexture = createTexture( MULTI_SCATTERING_SIZE, MULTI_SCATTERING_SIZE, 'Atmosphere.multiScattering' );
		this.skyViewTexture = createTexture( ...SKY_VIEW_SIZE, 'Atmosphere.skyView' );

		this.aerialPerspectiveTexture = new Storage3DTexture( AERIAL_PERSPECTIVE_SIZE, AERIAL_PERSPECTIVE_SIZE, AERIAL_PERSPECTIVE_SIZE );
		this.aerialPerspectiveTexture.type = HalfFloatType;
		this.aerialPerspectiveTexture.format = RGBAFormat;
		this.aerialPerspectiveTexture.magFilter = this.aerialPerspectiveTexture.minFilter = LinearFilter;
		this.aerialPerspectiveTexture.generateMipmaps = false;
		this.aerialPerspectiveTexture.name = 'Atmosphere.aerialPerspective';

		this._transmittance = texture( this.transmittanceTexture );
		this._multiScattering = texture( this.multiScatteringTexture );
		this._skyView = texture( this.skyViewTexture );
		this._aerialPerspective = texture3D( this.aerialPerspectiveTexture );

		this._transmittanceCompute = this._createTransmittance();
		this._multiScatteringCompute = this._createMultiScattering();
		this._skyViewCompute = this._createSkyView();
		this._aerialPerspectiveCompute = this._createAerialPerspective();

		this._parametersKey = '';

		/**
		 * The sky with the sun disc, for `scene.backgroundNode`.
		 *
		 * @type {Node<vec3>}
		 */
		this.skyNode = this.skyColor( normalWorldGeometry, true );

		/**
		 * Aerial perspective for `scene.fogNode`: the light the atmosphere scatters
		 * between the camera and a surface, and what it lets through.
		 *
		 * @type {Node<vec4>}
		 */
		this.aerialPerspectiveNode = this._createAerialPerspectiveNode();

		this._environmentScene = null;

	}

	// ------------------------------------------------------------------ the medium

	/**
	 * Densities at altitude h (km): Rayleigh, Mie and ozone (a tent between 10 and 40 km).
	 *
	 * @private
	 * @param {Node<float>} h
	 * @return {Node<vec3>}
	 */
	_densities( h ) {

		return vec3(
			exp( h.div( this.rayleighScaleHeight ).negate() ),
			exp( h.div( this.mieScaleHeight ).negate() ),
			max( abs( h.sub( 25 ) ).div( 15 ).oneMinus(), 0 )
		);

	}

	_extinction( d ) {

		return this.rayleighScattering.mul( d.x )
			.add( this.mieScattering.add( this.mieAbsorption ).mul( d.y ) )
			.add( this.ozoneAbsorption.mul( d.z ) );

	}

	/** Distance to the top of the atmosphere from radius r at zenith cosine mu (Bruneton 2017). */
	_distanceToTop( r, mu ) {

		const Rt = this.topRadius;
		return max( r.mul( mu ).negate().add( sqrt( max( r.mul( r ).mul( mu.mul( mu ).sub( 1 ) ).add( Rt * Rt ), 0 ) ) ), 0 );

	}

	_distanceToBottom( r, mu ) {

		const Rb = this.bottomRadius;
		return max( r.mul( mu ).negate().sub( sqrt( max( r.mul( r ).mul( mu.mul( mu ).sub( 1 ) ).add( Rb * Rb ), 0 ) ) ), 0 );

	}

	_intersectsGround( r, mu ) {

		const Rb = this.bottomRadius;
		return mu.lessThan( 0 ).and( r.mul( r ).mul( mu.mul( mu ).sub( 1 ) ).add( Rb * Rb ).greaterThanEqual( 0 ) );

	}

	/** Bruneton 2017's transmittance table coordinates of ( r, mu ). */
	_transmittanceUv( r, mu ) {

		const Rb = this.bottomRadius, Rt = this.topRadius;
		const H = Math.sqrt( Rt * Rt - Rb * Rb );

		const rho = sqrt( max( r.mul( r ).sub( Rb * Rb ), 0 ) );
		const d = this._distanceToTop( r, mu );
		const dMin = float( Rt ).sub( r ), dMax = rho.add( H );

		// the reference leaves the sub-texel remapping of this table off ("no real impact")
		return vec2( d.sub( dMin ).div( dMax.sub( dMin ) ), rho.div( H ) );

	}

	/** Transmittance toward the sun from radius r, zero where the planet hides it. */
	_sunTransmittance( r, muS ) {

		const Rb = this.bottomRadius;
		const horizon = sqrt( max( float( Rb ).div( r ).pow( 2 ).oneMinus(), 0 ) ).negate();
		const T = this._transmittance.sample( this._transmittanceUv( r, muS ) ).level( 0 ).rgb;

		return select( muS.lessThan( horizon ), vec3( 0 ), T );

	}

	_multiScatteringAt( r, muS ) {

		const Rb = this.bottomRadius, Rt = this.topRadius;
		const uv = clamp( vec2( muS.mul( 0.5 ).add( 0.5 ), r.sub( Rb ).div( Rt - Rb ) ), 0, 1 );

		return this._multiScattering.sample( fromUnitToSubUvs( uv, MULTI_SCATTERING_SIZE ) ).level( 0 ).rgb;

	}

	_rayleighPhase( nu ) {

		return nu.mul( nu ).add( 1 ).mul( 3 / ( 16 * PI ) );

	}

	_miePhase( nu ) {

		// Henyey-Greenstein, peaking toward the sun ( the reference's hgPhase( g, - cosTheta ) )
		const g = this.mieAnisotropy;
		const g2 = g.mul( g );
		const denom = g2.add( 1 ).sub( g.mul( nu ).mul( 2 ) );

		return g2.oneMinus().div( denom.mul( sqrt( denom ) ).mul( 4 * PI ) );

	}

	/**
	 * One step of the energy conserving integration of Hillaire 2015, in place.
	 *
	 * @private
	 */
	_accumulate( state, source, extinction, dt ) {

		const through = exp( extinction.mul( dt ).negate() ).toVar();
		state.L.addAssign( state.T.mul( source.sub( source.mul( through ) ).div( max( extinction, vec3( 1e-9 ) ) ) ) );
		state.T.mulAssign( through );

		return through;

	}

	// ------------------------------------------------------------------ tables

	_createTransmittance() {

		const [ width, height ] = TRANSMITTANCE_SIZE;
		const Rb = this.bottomRadius, Rt = this.topRadius;
		const H = Math.sqrt( Rt * Rt - Rb * Rb );
		const STEPS = 40;

		return Fn( () => {

			const x = instanceIndex.mod( width ), y = instanceIndex.div( width );
			const uv = vec2( x, y ).add( 0.5 ).div( vec2( width, height ) );

			// inverse of _transmittanceUv()
			const rho = uv.y.mul( H );
			const r = sqrt( rho.mul( rho ).add( Rb * Rb ) ).toVar();
			const dMin = float( Rt ).sub( r ), dMax = rho.add( H );
			const d = dMin.add( uv.x.mul( dMax.sub( dMin ) ) ).toVar();
			const mu = select( d.equal( 0 ), float( 1 ), clamp( float( H * H ).sub( rho.mul( rho ) ).sub( d.mul( d ) ).div( r.mul( d ).mul( 2 ) ), - 1, 1 ) ).toVar();

			const tMax = select( this._intersectsGround( r, mu ), this._distanceToBottom( r, mu ), this._distanceToTop( r, mu ) );
			const dt = tMax.div( STEPS ).toVar();
			const depth = vec3( 0 ).toVar();

			Loop( STEPS, ( { i } ) => {

				const t = float( i ).add( 0.3 ).mul( dt ); // the reference's sample offset within a segment
				const h = sqrt( t.mul( t ).add( r.mul( mu ).mul( t ).mul( 2 ) ).add( r.mul( r ) ) ).sub( Rb );
				depth.addAssign( this._extinction( this._densities( max( h, 0 ) ) ).mul( dt ) );

			} );

			textureStore( this.transmittanceTexture, uvec2( x, y ), vec4( exp( depth.negate() ), 1 ) );

		} )().compute( width * height, [ 64 ] ).setName( 'Atmosphere transmittance' );

	}

	/**
	 * One workgroup per texel, one invocation per direction: the 64 directions are
	 * summed in workgroup memory, as in the reference compute shader.
	 *
	 * @private
	 */
	_createMultiScattering() {

		const SIZE = MULTI_SCATTERING_SIZE, N = MULTI_SCATTERING_DIRECTIONS, SQRT_N = Math.sqrt( N );
		const Rb = this.bottomRadius, Rt = this.topRadius;
		const STEPS = 20;
		const sharedL = workgroupArray( 'vec3', N );
		const sharedF = workgroupArray( 'vec3', N );

		return Fn( () => {

			const texel = workgroupId.x;
			const x = texel.mod( SIZE ), y = texel.div( SIZE );
			const lane = invocationLocalIndex.toVar();

			const uv = fromSubUvsToUnit( vec2( x, y ).add( 0.5 ).div( SIZE ), SIZE );
			const muS = clamp( uv.x.mul( 2 ).sub( 1 ), - 1, 1 ).toVar();
			const r = clamp( uv.y.add( PLANET_RADIUS_OFFSET ), 0, 1 ).mul( Rt - Rb - PLANET_RADIUS_OFFSET ).add( Rb ).toVar();

			// a uniform direction on the sphere, stratified
			const a = float( lane.div( SQRT_N ) ).add( 0.5 ).div( SQRT_N );
			const b = float( lane.mod( SQRT_N ) ).add( 0.5 ).div( SQRT_N );
			const theta = a.mul( 2 * PI ), cosPhi = b.mul( 2 ).oneMinus(), sinPhi = sqrt( cosPhi.mul( cosPhi ).oneMinus() );
			const direction = vec3( cos( theta ).mul( sinPhi ), cosPhi, sin( theta ).mul( sinPhi ) ).toVar();

			const mu = direction.y;
			const nu = direction.x.mul( sqrt( muS.mul( muS ).oneMinus() ) ).add( mu.mul( muS ) ).toVar(); // sun in the xy plane

			const ground = this._intersectsGround( r, mu ).toVar();
			const tMax = select( ground, this._distanceToBottom( r, mu ), this._distanceToTop( r, mu ) ).toVar();
			const dt = tMax.div( STEPS ).toVar();

			const state = { L: vec3( 0 ).toVar(), T: vec3( 1 ).toVar() };
			const fms = vec3( 0 ).toVar();
			const ISOTROPIC = 1 / ( 4 * PI );

			Loop( STEPS, ( { i } ) => {

				const t = float( i ).add( 0.3 ).mul( dt );
				const rt = sqrt( t.mul( t ).add( r.mul( mu ).mul( t ).mul( 2 ) ).add( r.mul( r ) ) ).max( Rb + PLANET_RADIUS_OFFSET ).toVar();
				const muSt = r.mul( muS ).add( t.mul( nu ) ).div( rt );
				const d = this._densities( rt.sub( Rb ) ).toVar();
				const scattering = this.rayleighScattering.mul( d.x ).add( this.mieScattering.mul( d.y ) ).toVar();
				const extinction = this._extinction( d ).toVar();

				const T = state.T.toVar();
				const through = this._accumulate( state, this._sunTransmittance( rt, muSt ).mul( scattering ).mul( ISOTROPIC ), extinction, dt );
				// light scattered once more, isotropically: f_ms of equation 7
				fms.addAssign( T.mul( scattering.sub( scattering.mul( through ) ).div( max( extinction, vec3( 1e-9 ) ) ) ) );

			} );

			If( ground, () => {

				const muG = r.mul( muS ).add( tMax.mul( nu ) ).div( Rb );
				state.L.addAssign( state.T.mul( this._sunTransmittance( float( Rb ), muG ) ).mul( max( muG, 0 ) ).mul( this.groundAlbedo ).div( PI ) );

			} );

			sharedL.element( lane ).assign( state.L );
			sharedF.element( lane ).assign( fms );
			workgroupBarrier();

			for ( let stride = N / 2; stride >= 1; stride /= 2 ) {

				If( lane.lessThan( stride ), () => {

					sharedL.element( lane ).addAssign( sharedL.element( lane.add( stride ) ) );
					sharedF.element( lane ).addAssign( sharedF.element( lane.add( stride ) ) );

				} );

				workgroupBarrier();

			}

			If( lane.equal( 0 ), () => {

				// the mean over the sphere times the isotropic phase, integrated over 4 pi: equations 5 and 7
				const L2 = sharedL.element( 0 ).div( N );
				const f = sharedF.element( 0 ).div( N );
				// every further order: 1 + f + f^2 + ... = 1 / ( 1 - f ), equation 9
				textureStore( this.multiScatteringTexture, uvec2( x, y ), vec4( L2.div( f.oneMinus() ), 1 ) );

			} );

		} )().compute( SIZE * SIZE * N, [ N ] ).setName( 'Atmosphere multiple scattering' );

	}

	/** Sky-view coordinates (Hillaire 2020, non-linear in latitude). */
	_skyViewUv( intersectsGround, mu, lightViewCos, r ) {

		const Rb = this.bottomRadius;

		const vHorizon = sqrt( max( r.mul( r ).sub( Rb * Rb ), 0 ) );
		const beta = acos( vHorizon.div( r ) );
		const zenithHorizonAngle = float( PI ).sub( beta );
		const viewAngle = acos( clamp( mu, - 1, 1 ) );

		const above = sqrt( viewAngle.div( zenithHorizonAngle ).oneMinus().max( 0 ) ).oneMinus().mul( 0.5 );
		const below = sqrt( viewAngle.sub( zenithHorizonAngle ).div( beta ).max( 0 ) ).mul( 0.5 ).add( 0.5 );
		const v = select( intersectsGround, below, above );
		const u = sqrt( lightViewCos.mul( - 0.5 ).add( 0.5 ) );

		return vec2( fromUnitToSubUvs( u, SKY_VIEW_SIZE[ 0 ] ), fromUnitToSubUvs( v, SKY_VIEW_SIZE[ 1 ] ) );

	}

	_createSkyView() {

		const [ width, height ] = SKY_VIEW_SIZE;
		const Rb = this.bottomRadius;
		const { minSamples, maxSamples } = this;
		const r = this._viewHeight;

		return Fn( () => {

			const x = instanceIndex.mod( width ), y = instanceIndex.div( width );
			const uv = vec2( fromSubUvsToUnit( float( x ).add( 0.5 ).div( width ), width ), fromSubUvsToUnit( float( y ).add( 0.5 ).div( height ), height ) ).toVar();

			// inverse of _skyViewUv()
			const vHorizon = sqrt( max( r.mul( r ).sub( Rb * Rb ), 0 ) );
			const beta = acos( vHorizon.div( r ) ).toVar();
			const zenithHorizonAngle = float( PI ).sub( beta ).toVar();
			const a = uv.y.mul( 2 ).oneMinus().toVar(), b = uv.y.mul( 2 ).sub( 1 ).toVar();
			const above = a.mul( a ).oneMinus().mul( zenithHorizonAngle );
			const below = zenithHorizonAngle.add( beta.mul( b.mul( b ) ) );
			const mu = cos( select( uv.y.lessThan( 0.5 ), above, below ) ).toVar();
			const lightViewCos = uv.x.mul( uv.x ).mul( 2 ).sub( 1 ).negate().toVar();

			const muS = this.sunDirection.y.toVar();
			const sinZ = sqrt( mu.mul( mu ).oneMinus().max( 0 ) );
			const nu = sinZ.mul( lightViewCos ).mul( sqrt( muS.mul( muS ).oneMinus().max( 0 ) ) ).add( mu.mul( muS ) ).toVar();

			const tMax = select( this._intersectsGround( r, mu ), this._distanceToBottom( r, mu ), this._distanceToTop( r, mu ) ).toVar();

			// variable sample count, quadratic distribution (the reference's VariableSampleCount)
			const count = mix( float( minSamples ), float( maxSamples ), clamp( tMax.mul( 0.01 ), 0, 1 ) ).toVar();
			const countFloor = count.floor().toVar();
			const tMaxFloor = tMax.mul( countFloor ).div( count ).toVar();

			const phaseR = this._rayleighPhase( nu ).toVar(), phaseM = this._miePhase( nu ).toVar();
			const state = { L: vec3( 0 ).toVar(), T: vec3( 1 ).toVar() };

			Loop( { start: 0, end: count.ceil().toInt(), type: 'int' }, ( { i } ) => {

				const s0 = float( i ).div( countFloor ), s1 = float( i ).add( 1 ).div( countFloor );
				const t0 = s0.mul( s0 ).mul( tMaxFloor );
				const t1 = select( s1.greaterThan( 1 ), tMax, s1.mul( s1 ).mul( tMaxFloor ) );
				const dt = t1.sub( t0 ).toVar();
				const t = t0.add( dt.mul( 0.3 ) );

				const rt = sqrt( t.mul( t ).add( r.mul( mu ).mul( t ).mul( 2 ) ).add( r.mul( r ) ) ).max( Rb + PLANET_RADIUS_OFFSET ).toVar();
				const muSt = r.mul( muS ).add( t.mul( nu ) ).div( rt ).toVar();
				const d = this._densities( rt.sub( Rb ) ).toVar();
				const scatteringR = this.rayleighScattering.mul( d.x ), scatteringM = this.mieScattering.mul( d.y );

				const single = this._sunTransmittance( rt, muSt ).mul( scatteringR.mul( phaseR ).add( scatteringM.mul( phaseM ) ) );
				const multiple = this._multiScatteringAt( rt, muSt ).mul( scatteringR.add( scatteringM ) );

				this._accumulate( state, single.add( multiple ), this._extinction( d ), dt );

			} );

			textureStore( this.skyViewTexture, uvec2( x, y ), vec4( state.L, 1 ) );

		} )().compute( width * height, [ 64 ] ).setName( 'Atmosphere sky-view' );

	}

	_createAerialPerspective() {

		const SIZE = AERIAL_PERSPECTIVE_SIZE;
		const Rb = this.bottomRadius;
		const kmPerSlice = this.kilometersPerSlice;
		const r = this._viewHeight;

		return Fn( () => {

			const x = instanceIndex.mod( SIZE ), y = instanceIndex.div( SIZE );

			// the view ray through the centre of the froxel column
			const ndc = vec2( x, y ).add( 0.5 ).div( SIZE ).mul( 2 ).sub( 1 );
			const view = this._inverseProjection.mul( vec4( ndc, 0.5, 1 ) );
			const direction = normalize( this._cameraWorld.mul( vec4( view.xyz.div( view.w ), 0 ) ).xyz ).toVar();

			const mu = direction.y.toVar();
			const muS = this.sunDirection.y.toVar();
			const nu = dot( direction, this.sunDirection ).toVar();
			const phaseR = this._rayleighPhase( nu ).toVar(), phaseM = this._miePhase( nu ).toVar();

			const state = { L: vec3( 0 ).toVar(), T: vec3( 1 ).toVar() };
			const tPrevious = float( 0 ).toVar();

			Loop( SIZE, ( { i } ) => {

				// slices are spread quadratically, as in the reference
				const slice = float( i ).add( 0.5 ).div( SIZE ).pow( 2 ).mul( SIZE );
				const tSlice = slice.mul( kmPerSlice ).toVar();
				const dt = tSlice.sub( tPrevious ).mul( 0.5 ).toVar();

				for ( let k = 0; k < 2; k ++ ) {

					const t = tPrevious.add( dt.mul( k + 0.3 ) );
					// below the ground ( far froxels looking down ): keep the density of the surface
					const rt = sqrt( t.mul( t ).add( r.mul( mu ).mul( t ).mul( 2 ) ).add( r.mul( r ) ) ).max( Rb + PLANET_RADIUS_OFFSET ).toVar();
					const muSt = r.mul( muS ).add( t.mul( nu ) ).div( rt ).toVar();
					const d = this._densities( rt.sub( Rb ) ).toVar();
					const scatteringR = this.rayleighScattering.mul( d.x ), scatteringM = this.mieScattering.mul( d.y );

					const single = this._sunTransmittance( rt, muSt ).mul( scatteringR.mul( phaseR ).add( scatteringM.mul( phaseM ) ) );
					const multiple = this._multiScatteringAt( rt, muSt ).mul( scatteringR.add( scatteringM ) );

					this._accumulate( state, single.add( multiple ), this._extinction( d ), dt );

				}

				tPrevious.assign( tSlice );

				const transmittance = dot( state.T, vec3( 1 / 3 ) );
				textureStore( this.aerialPerspectiveTexture, uvec3( x, y, i ), vec4( state.L, transmittance.oneMinus() ) );

			} );

		} )().compute( SIZE * SIZE, [ 64 ] ).setName( 'Atmosphere aerial perspective' );

	}

	// ------------------------------------------------------------------ nodes

	/**
	 * Returns the radiance of the sky in a direction, from the sky-view table.
	 *
	 * @param {Node<vec3>} directionNode - World direction (unit vector).
	 * @param {boolean} [showSun=false] - Whether to draw the sun disc.
	 * @return {Node<vec3>}
	 */
	skyColor( directionNode, showSun = false ) {

		return Fn( () => {

			const direction = normalize( directionNode ).toVar();
			const sun = this.sunDirection;
			const r = this._viewHeight;
			const mu = direction.y;

			const horizontal = direction.xz.toVar(), sunHorizontal = sun.xz.toVar();
			const lengths = length( horizontal ).mul( length( sunHorizontal ) );
			const lightViewCos = select( lengths.greaterThan( 1e-5 ), dot( horizontal, sunHorizontal ).div( lengths ), float( 1 ) );
			const ground = this._intersectsGround( r, mu ).toVar();

			const color = this._skyView.sample( this._skyViewUv( ground, mu, lightViewCos, r ) ).level( 0 ).rgb.toVar();

			if ( showSun ) {

				// the disc, limb darkened (Hestroffer and Magnan 1998), averaging the sun illuminance over its solid angle
				const radius = this.sunAngularRadius;
				const angle = acos( clamp( dot( direction, sun ), - 1, 1 ) );
				const x = angle.div( radius ).toVar();
				const muDisc = sqrt( x.mul( x ).oneMinus().max( 0 ) );
				const alpha = vec3( 0.397, 0.503, 0.652 );
				const limb = pow( vec3( muDisc ), alpha ).mul( alpha.add( 2 ).mul( 0.5 ) ); // mean of mu^alpha over the disc is 2 / ( alpha + 2 )
				const aa = max( fwidth( x ), 1e-3 );
				const disc = smoothstep( aa.oneMinus(), aa.add( 1 ), x ).oneMinus().mul( select( ground, float( 0 ), float( 1 ) ) );
				const radiance = float( 1 ).div( radius.mul( radius ).mul( PI ) ); // illuminance of 1 over the disc

				If( disc.greaterThan( 0 ), () => {

					color.addAssign( this._transmittance.sample( this._transmittanceUv( r, mu ) ).level( 0 ).rgb.mul( limb ).mul( radiance.mul( disc ) ) );

				} );

			}

			return color.mul( this.sunIlluminance );

		} )();

	}

	_createAerialPerspectiveNode() {

		const SIZE = AERIAL_PERSPECTIVE_SIZE;

		return Fn( () => {

			const clip = cameraProjectionMatrix.mul( vec4( positionView, 1 ) );
			const uv = clip.xy.div( clip.w ).mul( 0.5 ).add( 0.5 );

			const slice = length( positionView ).mul( this.kilometersPerUnit ).div( this.kilometersPerSlice ).toVar();
			const weight = clamp( slice.mul( 2 ), 0, 1 ); // fades to nothing at the camera
			const w = sqrt( max( slice, 0.5 ).div( SIZE ) );

			const ap = this._aerialPerspective.sample( vec3( uv, w ) ).level( 0 ).mul( weight ).toVar();

			return vec4( output.rgb.mul( ap.a.oneMinus() ).add( ap.rgb.mul( this.sunIlluminance ) ), output.a );

		} )();

	}

	// ------------------------------------------------------------------ update

	_getParametersKey() {

		const values = [
			this.rayleighScattering.value, this.rayleighScaleHeight.value, this.mieScattering.value, this.mieAbsorption.value,
			this.mieScaleHeight.value, this.ozoneAbsorption.value, this.groundAlbedo.value
		];

		return values.map( ( v ) => typeof v === 'number' ? v : v.toArray().join() ).join( ';' );

	}

	/**
	 * Updates the tables for a camera. Call once per frame before rendering.
	 *
	 * @param {Renderer} renderer - The renderer.
	 * @param {Camera} camera - The camera the aerial perspective is computed for.
	 */
	update( renderer, camera ) {

		const key = this._getParametersKey();

		if ( key !== this._parametersKey ) {

			this._parametersKey = key;
			renderer.compute( this._transmittanceCompute );
			renderer.compute( this._multiScatteringCompute );

		}

		camera.updateMatrixWorld();

		const altitude = this.groundAltitude + camera.matrixWorld.elements[ 13 ] * this.kilometersPerUnit;
		this._viewHeight.value = this.bottomRadius + Math.max( altitude, 0.001 );
		this._inverseProjection.value.copy( camera.projectionMatrixInverse );
		this._cameraWorld.value.copy( camera.matrixWorld );

		renderer.compute( this._skyViewCompute );
		renderer.compute( this._aerialPerspectiveCompute );

	}

	/**
	 * A scene that only contains the sky, without the sun disc, for an environment map:
	 * `pmremGenerator.fromScene( atmosphere.getEnvironmentScene() )`.
	 *
	 * @return {Scene}
	 */
	getEnvironmentScene() {

		if ( this._environmentScene === null ) {

			const material = new MeshBasicNodeMaterial( { side: BackSide, depthWrite: false } );
			material.colorNode = this.skyColor( normalWorldGeometry );
			material.fog = false;

			this._environmentScene = new Scene();
			this._environmentScene.add( new Mesh( new SphereGeometry( 1, 32, 16 ), material ) );

		}

		return this._environmentScene;

	}

	/**
	 * Computes on the CPU the transmittance of the atmosphere toward the sun, as seen
	 * from an altitude: the colour of the sunlight, fading as the disc sets.
	 *
	 * @param {number} altitude - Altitude of the observer above the scene origin, in scene units.
	 * @param {Color} target - The result.
	 * @return {Color} The transmittance.
	 */
	getSunTransmittance( altitude, target ) {

		const Rb = this.bottomRadius, Rt = this.topRadius;
		const r = Rb + Math.max( this.groundAltitude + altitude * this.kilometersPerUnit, 0.001 );
		const muS = this.sunDirection.value.y;

		// the part of the disc above the horizon
		const horizon = - Math.sqrt( Math.max( 0, 1 - ( Rb / r ) ** 2 ) );
		const elevation = Math.asin( Math.min( 1, Math.max( - 1, muS ) ) ) - Math.asin( horizon );
		const visible = Math.min( 1, Math.max( 0, elevation / ( 2 * this.sunAngularRadius.value ) + 0.5 ) );

		if ( visible === 0 ) return target.setRGB( 0, 0, 0 );

		const mu = Math.max( muS, horizon + 1e-4 );
		const tMax = - r * mu + Math.sqrt( Math.max( 0, r * r * ( mu * mu - 1 ) + Rt * Rt ) );
		const STEPS = 40;
		const dt = tMax / STEPS;

		const beta = this.rayleighScattering.value, ozone = this.ozoneAbsorption.value;
		const mie = this.mieScattering.value + this.mieAbsorption.value;
		const depth = [ 0, 0, 0 ];

		for ( let i = 0; i < STEPS; i ++ ) {

			const t = ( i + 0.3 ) * dt;
			const h = Math.max( 0, Math.sqrt( t * t + 2 * r * mu * t + r * r ) - Rb );
			const dR = Math.exp( - h / this.rayleighScaleHeight.value );
			const dM = Math.exp( - h / this.mieScaleHeight.value );
			const dO = Math.max( 0, 1 - Math.abs( h - 25 ) / 15 );

			depth[ 0 ] += ( beta.x * dR + mie * dM + ozone.x * dO ) * dt;
			depth[ 1 ] += ( beta.y * dR + mie * dM + ozone.y * dO ) * dt;
			depth[ 2 ] += ( beta.z * dR + mie * dM + ozone.z * dO ) * dt;

		}

		return target.setRGB( Math.exp( - depth[ 0 ] ) * visible, Math.exp( - depth[ 1 ] ) * visible, Math.exp( - depth[ 2 ] ) * visible );

	}

	/**
	 * Frees the GPU resources.
	 */
	dispose() {

		this.transmittanceTexture.dispose();
		this.multiScatteringTexture.dispose();
		this.skyViewTexture.dispose();
		this.aerialPerspectiveTexture.dispose();

		this._transmittanceCompute.dispose();
		this._multiScatteringCompute.dispose();
		this._skyViewCompute.dispose();
		this._aerialPerspectiveCompute.dispose();

		if ( this._environmentScene !== null ) {

			const mesh = this._environmentScene.children[ 0 ];
			mesh.geometry.dispose();
			mesh.material.dispose();

		}

	}

}

function createTexture( width, height, name ) {

	const t = new StorageTexture( width, height );
	t.type = HalfFloatType;
	t.format = RGBAFormat;
	t.magFilter = t.minFilter = LinearFilter;
	t.generateMipmaps = false;
	t.name = name;

	return t;

}

export { Atmosphere };
