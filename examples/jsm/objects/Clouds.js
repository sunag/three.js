import {
	BackSide,
	ClampToEdgeWrapping,
	Color,
	DataTexture,
	HalfFloatType,
	LinearFilter,
	LinearMipmapLinearFilter,
	Mesh,
	MeshBasicNodeMaterial,
	RGBAFormat,
	RepeatWrapping,
	Scene,
	SphereGeometry,
	Storage3DTexture,
	StorageTexture,
	MathUtils,
	UnsignedByteType,
	Vector2,
	Vector3,
	Vector4
} from 'three/webgpu';

import {
	Break, Fn, If, Loop, abs, asin, atan, bool, cameraPosition, int, clamp, convertToTexture, cos, dot, exp, float, floor, fract, getViewPosition, instanceIndex, instancedArray, length, log2, luminance, max, min, mix,
	normalWorldGeometry, normalize, output, positionWorld, pow, reference, screenCoordinate, select, screenUV, sin, smoothstep, sqrt, texture, texture3D, textureLoad, textureSize, textureStore, uint, uniform, uvec2, uvec3, vec2, vec3, vec4, vertexStage
} from 'three/tsl';

const NOISE_SIZE = 128;
const DETAIL_SIZE = 32;
const WEATHER_SIZE = 512;
const CIRRUS_SIZE = 1024;
const PANORAMA_SIZE = [ 2048, 512 ]; // at a resolution of 1
const SHADOW_SIZE = 512;
const AMBIENT_SIZE = 64; // sectors of azimuth of the light below the clouds
const TILES = 16; // a frame refreshes one texel in each block of 4 × 4
// the texel of a block refreshed at each frame of TILES, in the order of a 4 × 4 Bayer matrix: the texels of a frame
// spread evenly, so that while the sky changes those not yet refreshed make a fine dither, which the filtering
// smooths, rather than lines
const TILE_ORDER = [ 0, 10, 2, 8, 5, 15, 7, 13, 1, 11, 3, 9, 4, 14, 6, 12 ];
// the blocks out of the window of azimuth the camera looks through are refreshed in one round of the tiles out of
// these: the clouds drift a few metres in the second it takes
const SLOW_ROUNDS = 4;
const SHAFT_STEPS = 32; // samples of the air in front of a pixel
const SHAFT_LINES = 540; // the most lines of pixels the shafts are marched at: they are soft, and no finer on a larger screen
const SHAFT_SHADOW_STEPS = 8; // along the line from a sample to the light, against the land
const SHAFT_SHADOW_STRIDE = 4; // samples of the air that share a line to the light: the shadows of the land are wide
const SHAFT_SHADOW_REACH = 30000; // m, the farthest the land is looked for along it
const SHAFT_MEAN_STEPS = 16; // samples of the sky around the light, for the mean
const SHAFT_MEAN_RADIUS = 0.35; // of the sky around the light, radians
const SHAFT_MAX_RATIO = 4; // the brightest a shaft gets, against the mean
const SHAFT_SHARE = 0.6; // the most of the light of a pixel the shafts share out
const EARTH_RADIUS = 6360000; // m

// the noise repeats ( m ); every field repeats over DRIFT_PERIOD, where the drift wraps
const SHAPE_PERIOD = 6000;
const WARP_PERIOD = 48000; // of the turned lattice: 5 x 1.6 x SHAPE_PERIOD, a divisor of DRIFT_PERIOD
const WARP_AMPLITUDE = 3000; // m
const DETAIL_PERIOD = 750;
const WEATHER_PERIOD = 48000;
const BROAD_PERIOD = 32000;
const CIRRUS_PERIOD = 38400;
const DRIFT_PERIOD = 192000;
// the air rises in a cumulus at a few metres a second: what the two sizes of the small shapes move by in a
// second, in their periods
const RISE = [
	/*@__PURE__*/ new Vector3( 0.9, 2.4, 0.5 ).divideScalar( DETAIL_PERIOD ),
	/*@__PURE__*/ new Vector3( - 0.7, 3.4, 1.1 ).divideScalar( DETAIL_PERIOD / 3.07 )
];
const CIRRUS_ALTITUDE = 8000; // m

const MARCH_STEPS = 144;
const STEP_BASE = 42; // m, the step near the observer
const STEP_GROWTH = 0.0074; // the step grows with the distance
const MAX_DISTANCE = 70000; // m
const SUN_GAIN = 3.45; // the light the clouds scatter many times, on top of the octaves
const AMBIENT_GAIN = 0.94;

// the part of the sky the heaps cover ( columns of transmittance below 0.5 ), measured for
// thresholds of the heaps: the noise erodes about half of the area the weather gives them
const HEAPS = [
	[ 0, 0.12 ], [ 0.016, 0.2 ], [ 0.074, 0.3 ], [ 0.146, 0.4 ], [ 0.218, 0.5 ], [ 0.287, 0.6 ], [ 0.357, 0.7 ],
	[ 0.425, 0.8 ], [ 0.489, 0.9 ], [ 0.551, 1 ], [ 0.608, 1.1 ], [ 0.656, 1.2 ], [ 0.671, 1.3 ]
];

class Clouds {

	/**
	 * Constructs new clouds.
	 *
	 * @param {Atmosphere} atmosphere - The atmosphere that lights the clouds and that they are seen through.
	 * @param {Object} [parameters] - The parameters.
	 * @param {number} [parameters.bottom=650] - Altitude of the base of the layer, metres.
	 * @param {number} [parameters.top=1750] - Altitude of the top of the layer, metres.
	 * @param {number} [parameters.coverage=0.3] - Part of the sky the clouds cover, 0..1.
	 * @param {number} [parameters.shadowExtent=16000] - Side of the square, centred on the origin, where the clouds cast shadows, metres.
	 * @param {number} [parameters.resolution=1] - Scale of the panorama the clouds are marched into ( 2048 × 512 at 1 ), see `setResolution()`.
	 */
	constructor( atmosphere, parameters = {} ) {

		const {
			bottom = 650,
			top = 1750,
			coverage = 0.3,
			shadowExtent = 16000,
			resolution = 1
		} = parameters;

		this.atmosphere = atmosphere;

		/**
		 * Altitude of the base of the layer, metres.
		 *
		 * @type {UniformNode<float>}
		 */
		this.bottom = uniform( bottom );

		/**
		 * Altitude of the top of the layer, metres.
		 *
		 * @type {UniformNode<float>}
		 */
		this.top = uniform( top );

		/**
		 * Part of the sky the clouds cover, 0..1.
		 *
		 * @type {UniformNode<float>}
		 */
		this.coverage = uniform( coverage );

		/**
		 * Extinction coefficient of the densest cloud, 1/m.
		 *
		 * @type {UniformNode<float>}
		 */
		this.extinction = uniform( 0.058 );

		/**
		 * Type of the clouds, 0..1: flat layers ( stratocumulus ) to towering cumulus.
		 *
		 * @type {UniformNode<float>}
		 */
		this.cloudType = uniform( 0.95 );

		/**
		 * How much the small noise erodes the edges of the clouds, 0..1.
		 *
		 * @type {UniformNode<float>}
		 */
		this.erosion = uniform( 0.5 );

		/**
		 * Density of the clouds, a factor of their extinction: above 1, thicker and darker clouds.
		 *
		 * @type {UniformNode<float>}
		 */
		this.density = uniform( 1 );

		/**
		 * Stratiform part of the clouds, 0..1: heaped cumulus at 0, a flat and soft deck at 1.
		 * With a coverage above 0.8 a continuous deck closes the gaps: an overcast sky.
		 *
		 * @type {UniformNode<float>}
		 */
		this.flatness = uniform( 0 );

		/**
		 * Extinction of the rain and the mist below the clouds, 1/m. They take the light of the
		 * clouds and grey the distance: 0 in fair weather, 1e-3 is a visibility of about 4 km
		 * ( Koschmieder: 3.9 / extinction ).
		 *
		 * @type {UniformNode<float>}
		 */
		this.haze = uniform( 0 );

		/**
		 * Scale of the crepuscular rays, the shafts of light the shadows of the clouds cut in the
		 * haze ( see `shaftsNode()` ): 1 for the light the haze scatters, 0 leaves them out.
		 *
		 * @type {UniformNode<float>}
		 * @default 1
		 */
		this.shaftIntensity = uniform( 1 );

		/**
		 * The depth of air, metres, over which the crepuscular rays build up in front of what the
		 * scene shows, about the scale of the haze: the shafts are the shadows of clouds a few
		 * kilometres off, and show over the sea far out, not over the water at hand.
		 *
		 * @type {UniformNode<float>}
		 * @default 3000
		 */
		this.shaftDistance = uniform( 3000 );

		/**
		 * A lightning flash that lights the clouds from within: its direction ( xyz ) and
		 * brightness ( w, relative to the sun illuminance ).
		 *
		 * @type {UniformNode<vec4>}
		 */
		this.lightning = uniform( new Vector4( 0, 0.3, - 1, 0 ) );

		/**
		 * Wind at the altitude of the clouds, m/s ( x, z ).
		 *
		 * @type {Vector2}
		 */
		this.wind = new Vector2( 5, 2 );

		/**
		 * Offset of the cloud field, metres ( x, z ): the clouds have moved by minus this, with
		 * the wind. It wraps every 192 km.
		 *
		 * @type {UniformNode<vec2>}
		 */
		this.drift = uniform( new Vector2() );

		/**
		 * High clouds at 8 km: x = cirrus ( fibrous veils ), y = cirrocumulus ( fine ripples ),
		 * z = brightness.
		 *
		 * @type {UniformNode<vec3>}
		 */
		this.cirrus = uniform( new Vector3( 0.6, 0.14, 1 ) );

		/**
		 * Pace at which the clouds change as they drift, a factor: their small shapes rise
		 * through them as the air does in a cumulus, a few metres a second, and their edges
		 * roll over. 0 leaves them as they are.
		 *
		 * @type {number}
		 * @default 1
		 */
		this.evolution = 1;

		this.shadowExtent = shadowExtent;

		this._origin = uniform( new Vector3() ); // the observer of the panorama
		this._tile = uniform( 0, 'uint' );
		this._round = uniform( 0, 'uint' ); // of the refreshes, for the blocks that wait
		this._pace = uniform( 1, 'uint' ); // rounds between the refreshes of a block, see update()
		this._window = uniform( new Vector2( 0.5, 1 ) ); // the azimuth the camera looks through: centre and half width, in turns
		this._jitter = uniform( 0 );
		this._blend = uniform( 1 ); // weight of a refresh in the running average
		this._shadowBlend = uniform( 1 ); // the same, for the shadows
		this._lightDirection = uniform( new Vector3( 0, 1, 0 ) ); // toward the sun, or the moon at night
		this._lightColor = uniform( new Color() ); // its light at the altitude of the clouds
		this._airExtinction = uniform( new Vector3() ); // 1/m, between the observer and the clouds
		this._heaps = uniform( 0 ); // the threshold of the heaps that covers the part of the sky set by the coverage
		this._optics = uniform( new Vector4( SUN_GAIN, AMBIENT_GAIN, 0, 0 ) ); // sun gain, ambient gain, light of a deck, grey ambient
		this._rise = [ uniform( new Vector3() ), uniform( new Vector3() ) ]; // how far the two sizes of the small shapes have risen, in their periods

		// textures

		this.noiseTexture = new Storage3DTexture( NOISE_SIZE, NOISE_SIZE, NOISE_SIZE );
		this.noiseTexture.type = UnsignedByteType;
		this.noiseTexture.format = RGBAFormat;
		this.noiseTexture.wrapS = this.noiseTexture.wrapT = this.noiseTexture.wrapR = RepeatWrapping;
		this.noiseTexture.magFilter = this.noiseTexture.minFilter = LinearFilter;
		this.noiseTexture.generateMipmaps = false;
		this.noiseTexture.name = 'Clouds.noise';

		this.detailTexture = new Storage3DTexture( DETAIL_SIZE, DETAIL_SIZE, DETAIL_SIZE );
		this.detailTexture.type = UnsignedByteType;
		this.detailTexture.format = RGBAFormat;
		this.detailTexture.wrapS = this.detailTexture.wrapT = this.detailTexture.wrapR = RepeatWrapping;
		this.detailTexture.magFilter = this.detailTexture.minFilter = LinearFilter;
		this.detailTexture.generateMipmaps = false;
		this.detailTexture.name = 'Clouds.detail';

		// the weather is equalised on the CPU ( so the coverage is the part of the sky covered ): empty until then
		this.weatherTexture = new DataTexture( new Uint8Array( WEATHER_SIZE * WEATHER_SIZE * 4 ), WEATHER_SIZE, WEATHER_SIZE );
		this.weatherTexture.wrapS = this.weatherTexture.wrapT = RepeatWrapping;
		this.weatherTexture.magFilter = LinearFilter;
		this.weatherTexture.minFilter = LinearMipmapLinearFilter;
		this.weatherTexture.generateMipmaps = true;
		this.weatherTexture.name = 'Clouds.weather';
		this._weatherBuffer = instancedArray( WEATHER_SIZE * WEATHER_SIZE, 'vec4' ).setName( 'cloudsWeather' );

		this._resolution = resolution;
		const [ width, height ] = panoramaSize( resolution );
		this._panoramaWidth = uniform( width ); // for the nodes that read the panorama: they outlive a change of its size

		this.panoramaTexture = createTexture( width, height, 'Clouds.panorama' );
		this.panoramaTexture.wrapS = RepeatWrapping;
		this.panoramaTexture.minFilter = LinearMipmapLinearFilter;
		this.panoramaTexture.generateMipmaps = true; // the reflections of a rough surface read blurred levels

		this._history = instancedArray( width * height, 'vec4' ).setName( 'cloudsHistory' );

		this.shadowTexture = createTexture( SHADOW_SIZE, SHADOW_SIZE, 'Clouds.shadow' );
		this._shadowHistory = instancedArray( SHADOW_SIZE * SHADOW_SIZE, 'float' ).setName( 'cloudsShadowHistory' );

		this.cirrusTexture = new StorageTexture( CIRRUS_SIZE, CIRRUS_SIZE );
		this.cirrusTexture.type = UnsignedByteType;
		this.cirrusTexture.format = RGBAFormat;
		this.cirrusTexture.wrapS = this.cirrusTexture.wrapT = RepeatWrapping;
		this.cirrusTexture.magFilter = LinearFilter;
		this.cirrusTexture.minFilter = LinearMipmapLinearFilter;
		this.cirrusTexture.generateMipmaps = true;
		this.cirrusTexture.name = 'Clouds.cirrus';

		this._noise = texture3D( this.noiseTexture );
		this._detail = texture3D( this.detailTexture );
		this._weatherMap = texture( this.weatherTexture );
		this._panorama = texture( this.panoramaTexture );
		this._shadow = texture( this.shadowTexture );

		// the sky and the clouds averaged over wide sectors of azimuth: the light below the clouds
		this.ambientTexture = createTexture( AMBIENT_SIZE, 1, 'Clouds.ambient' );
		this.ambientTexture.wrapS = RepeatWrapping;
		this._ambient = texture( this.ambientTexture );
		this._cirrus = texture( this.cirrusTexture );

		this._noiseCompute = createNoise( this.noiseTexture );
		this._detailCompute = createDetail( this.detailTexture );
		this._weatherCompute = createWeather( this._weatherBuffer );
		this._cirrusCompute = createCirrus( this.cirrusTexture );
		this._stride = 1; // side of the squares of texels a change that goes on is marched in, a texel of each at a frame
		this._panoramaCompute = this._createPanoramas(); // all the texels, a texel of each tile, a texel of each square of the stride
		this._shadowCompute = [ this._createShadow( false ), this._createShadow( true ) ];
		this._ambientCompute = this._createAmbient();

		/**
		 * The sky with the sun, the moon, the stars and the clouds, for `scene.backgroundNode`.
		 *
		 * @type {Node<vec3>}
		 */
		this.skyNode = this.skyColor( normalWorldGeometry, true );

		/**
		 * The aerial perspective of the atmosphere, greyed by the clouds that close the sky
		 * and by the rain below them, for `scene.fogNode`.
		 *
		 * @type {Node<vec4>}
		 */
		this.aerialPerspectiveNode = this._createAerialPerspectiveNode();

		this._frame = 0;
		this._frameTime = 1 / 60; // seconds, smoothed
		this._rounds = 1; // between the refreshes of a block in view, for the frame rate
		this._key = '';
		this._changing = false; // the parameters changed in the last frame
		this._settling = 0; // frames the panorama still takes to settle, after a change that went on
		this._needsNoise = true;
		this._environmentScene = null;
		this._shaftLayers = []; // of shaftsNode(), sized for the screen in update()

	}

	// ------------------------------------------------------------------ density ( after Horizon Drive )

	/**
	 * Weather at a point of the field: coverage ( r ), cloud type ( g ), deck ( b ) and grain ( a ).
	 *
	 * @private
	 * @param {Node<vec3>} p - Field position: world xz plus the drift, and the altitude.
	 * @return {Node<vec4>}
	 */
	_weather( p ) {

		// meander with height, so the clouds do not rise as straight columns
		const xz = p.xz.add( vec2( sin( p.y.mul( 0.0043 ) ), sin( p.y.mul( 0.0031 ).add( 2 ) ) ).mul( 380 ) ).toVar();
		const w = this._weatherMap.sample( xz.div( WEATHER_PERIOD ) ).level( 0 ).toVar();
		// a second, offset octave hides the repetition of the map
		const broad = this._weatherMap.sample( xz.div( BROAD_PERIOD ).add( vec2( 0.37, 0.61 ) ) ).level( 0 ).b;

		return vec4( clamp( w.r.add( broad.sub( 0.5 ).mul( 0.35 ) ), 0, 1 ), w.gba );

	}

	/**
	 * Density of the layer, 0..1.
	 *
	 * @private
	 * @param {Node<vec3>} p - Field position.
	 * @param {Node<vec4>} w - The weather at p.
	 * @param {boolean} detailed - Whether the small noise erodes the edges.
	 * @return {Node<float>}
	 */
	_density( p, w, detailed ) {

		const result = float( 0 ).toVar();
		const hf = p.y.sub( this.bottom ).div( this.top.sub( this.bottom ) ).toVar();

		If( hf.greaterThan( 0 ).and( hf.lessThan( 1 ) ), () => {

			const c = this.coverage;
			const h = this._heaps;
			const heaps = smoothstep( h.oneMinus().sub( 0.04 ), h.oneMinus().add( 0.34 ), w.r.add( w.a.sub( 0.5 ).mul( 0.22 ) ) ).mul( 0.92 );
			// an overcast sky keeps a thinner but continuous deck in the gaps
			const coverage = max( heaps, smoothstep( 0.8, 1, c ).mul( mix( w.b.mul( 0.25 ).add( 0.45 ), 1, smoothstep( 0.9, 1, c ) ) ) ).toVar();

			If( coverage.greaterThan( 0.002 ), () => {

				const type = clamp( this.cloudType.add( w.g.sub( 0.5 ).mul( 0.4 ) ), 0, 1 ).toVar();
				// every cumulus column reaches its own height
				const reach = mix( 1, mix( 0.42, 1, smoothstep( 0.15, 0.9, w.g.mul( 0.6 ).add( coverage.mul( 0.4 ) ) ) ), type ).toVar();

				If( hf.lessThanEqual( reach ), () => {

					// the shapes shifted by a second lattice, turned by atan( 3 / 4 ) and 1.6 times larger: they
					// no longer repeat every SHAPE_PERIOD, and the field still repeats over DRIFT_PERIOD
					const lattice = this._noise.sample( vec3( p.x.mul( 4 ).add( p.z.mul( 3 ) ), p.y.mul( 5 ), p.z.mul( 4 ).sub( p.x.mul( 3 ) ) ).div( WARP_PERIOD ) ).level( 0 );
					const warp = lattice.rg.sub( 0.5 ).mul( WARP_AMPLITUDE );
					const n = this._noise.sample( p.add( vec3( warp.x, 0, warp.y ) ).div( SHAPE_PERIOD ) ).level( 0 ).toVar();
					// an uneven condensation level gives the flat bases some relief
					const relief = clamp( n.b.mul( 1.6 ).sub( 0.45 ), 0, 1 ).mul( 0.12 ).add( w.a.mul( 0.035 ) ).mul( smoothstep( 0.1, 0.4, hf ).oneMinus() );
					const x = hf.sub( relief ).div( reach );
					const profile = smoothstep( 0, mix( 0.1, 0.075, type ), x ).mul( smoothstep( mix( 0.18, 0.4, type ), mix( 0.5, 1, type ), x ).oneMinus() ).toVar();

					If( profile.greaterThan( 0 ), () => {

						// billows: Perlin-Worley eroded by Worley octaves ( Schneider 2015 )
						const billows = dot( n.gba, vec3( 0.625, 0.25, 0.125 ) );
						const base = clamp( n.r.sub( billows.oneMinus() ).div( billows ).mul( 1.12 ), 0, 1 ).toVar();
						// a deck: the billows flatten into a smooth, even layer
						base.assign( mix( base, base.mul( 0.55 ).add( w.b.mul( 0.45 ).add( 0.55 ).mul( 0.45 ) ), this.flatness ) );
						// past what the heaps can cover, the gaps between the billows close ( a deck has fewer )
						base.assign( mix( base, base.mul( 0.5 ).add( 0.5 ), smoothstep( 0.65, 1, c ).mul( mix( 1, 0.45, this.flatness ) ) ) );
						const d = clamp( base.mul( profile ).sub( coverage.oneMinus() ).div( coverage ), 0, 1 ).mul( coverage ).toVar();

						If( d.greaterThan( 0 ), () => {

							if ( detailed ) {

								const offset = n.gb.sub( 0.5 ).mul( 0.6 );
								const dp = p.div( DETAIL_PERIOD ).add( vec3( offset.x, 0, offset.y ) ).toVar();
								// the small shapes rise through the cloud, each size at its pace: the edges roll over
								const fine = dot( this._detail.sample( dp.sub( this._rise[ 0 ] ) ).level( 0 ).rgb, vec3( 0.625, 0.25, 0.125 ) ).toVar();
								// a second, smaller octave crisps the edges
								fine.assign( mix( fine, this._detail.sample( dp.mul( 3.07 ).add( 0.31 ).sub( this._rise[ 1 ] ) ).level( 0 ).r, 0.34 ) );
								fine.assign( clamp( fine.sub( 0.27 ).mul( 2.3 ), 0, 1 ) );

								// wispy at the base, billowing toward the top, ragged undersides
								const lower = clamp( hf.mul( 5 ), 0, 1 );
								const erode = mix( fine, fine.oneMinus(), lower ).mul( this.erosion ).mul( lower.mul( - 0.45 ).add( 1.45 ) ).toVar();
								d.assign( clamp( d.sub( erode.mul( d.mul( - 0.6 ).add( 1 ) ) ).div( erode.mul( - 0.6 ).add( 1 ) ), 0, 1 ) );

							}

							// a closed deck is continuous: the erosion does not pierce it
							d.assign( max( d, smoothstep( 0.9, 1, c ).mul( profile ).mul( 0.12 ) ) );

							// cumulus condense with crisp boundaries, decks stay soft; soft bases, dense rising tops
							result.assign( clamp( d.mul( mix( 2.1, 1, this.flatness ) ), 0, 1 ).mul( this.density ).mul( mix( 0.5, 1, smoothstep( 0.02, 0.45, hf.div( reach ) ) ) ) );

						} );

					} );

				} );

			} );

		} );

		return result;

	}

	/** Altitude at a distance t along a ray from altitude h0 at zenith cosine mu, over a curved Earth. */
	_altitude( h0, mu, t ) {

		return h0.add( mu.mul( t ) ).add( t.mul( t ).mul( mu.mul( mu ).oneMinus() ).div( 2 * EARTH_RADIUS ) );

	}

	/** Optical depth toward the light from a point of the layer: a few growing steps. */
	_opticalDepthToSun( p, w0 ) {

		const L = this._lightDirection;
		let depth = float( 0 ), t = 0, ds = 45;

		for ( let i = 0; i < 6; i ++ ) {

			const q = p.add( L.mul( t + ds * 0.5 ) ).toVar();
			const w = i < 3 ? w0 : this._weather( q );
			depth = depth.add( this._density( q, w, i < 2 ).mul( ds ) );
			t += ds;
			ds *= 1.78;

		}

		return depth.mul( this.extinction );

	}

	// ------------------------------------------------------------------ panorama

	/**
	 * Light of the clouds along a ray ( rgb, seen through the air in front of them )
	 * and their transmittance ( a ).
	 *
	 * @private
	 */
	_march( direction, jitter ) {

		const atmosphere = this.atmosphere;
		const L = this._lightDirection;
		const h0 = this._origin.y;
		const mu = direction.y;
		const field = this._origin.xz.add( this.drift ).toVar();

		const radiance = vec3( 0 ).toVar();
		const transmittance = float( 1 ).toVar();
		const distSum = float( 0 ).toVar(), weightSum = float( 0 ).toVar();

		const tIn = shellDistance( this.bottom, h0, max( mu, - 0.002 ) ).toVar();

		If( mu.greaterThan( - 0.008 ).and( tIn.lessThan( MAX_DISTANCE ) ), () => {

			const tEnd = min( shellDistance( this.top, h0, max( mu, - 0.002 ) ), tIn.add( 30000 ) ).toVar();

			// multiple scattering as successively flatter, weaker octaves ( Wrenninge et al. 2013 ),
			// with a narrow forward peak for the silver linings
			const nu = dot( direction, L ).toVar();
			const phase = ( c ) => mix( henyeyGreenstein( nu, 0.76 * c ), henyeyGreenstein( nu, - 0.34 * c ), 0.3 ).add( henyeyGreenstein( nu, 0.93 ).mul( 0.14 * c * c * c ) ).toVar();
			const p0 = phase( 1 ), p1 = phase( 0.55 ), p2 = phase( 0.3 );
			const away = smoothstep( - 0.4, 0.7, nu ).oneMinus().toVar(); // the dark edges of the clouds seen away from the sun

			const sun = this._lightColor.toVar();
			// the sky above and around, and the light the sea reflects ( an albedo of 0.1 ), as irradiance
			const skyTop = atmosphere.skyColor( vec3( 0, 1, 0 ) ).mul( Math.PI ).toVar();
			const skyHorizon = atmosphere.skyColor( normalize( vec3( L.z, 0.05, L.x.negate() ) ) ).mul( Math.PI ).toVar();
			const ground = sun.mul( max( L.y, 0 ) ).add( skyTop ).mul( 0.1 );
			const optics = this._optics;
			const ambientTop = skyTop.mul( 0.95 ).add( skyHorizon.mul( 0.35 ) ).mul( optics.y ).toVar();
			const ambientBottom = ground.mul( 0.75 ).add( skyHorizon.mul( 0.3 ) ).mul( optics.y ).toVar();
			// under a thick deck the ambient light is no longer blue
			ambientTop.assign( mix( ambientTop, vec3( luminance( ambientTop ) ), optics.w ) );
			ambientBottom.assign( mix( ambientBottom, vec3( luminance( ambientBottom ) ), optics.w ) );
			// the light a deck diffuses through itself, from the sun and the sky above it
			const deckLight = sun.mul( max( L.y, 0.04 ) ).add( skyTop ).mul( optics.z.div( Math.PI ) ).toVar();
			deckLight.assign( mix( deckLight, vec3( luminance( deckLight ) ), optics.w ) );

			const t = tIn.add( jitter.mul( max( STEP_BASE, tIn.mul( STEP_GROWTH ) ) ) ).toVar();
			const coarse = bool( true ).toVar();
			const misses = int( 0 ).toVar();

			Loop( MARCH_STEPS, () => {

				If( t.greaterThanEqual( tEnd ), () => {

					Break();

				} );

				const dt = max( STEP_BASE, t.mul( STEP_GROWTH ) ).toVar();
				const alt = this._altitude( h0, mu, t ).toVar();
				const p = vec3( field.x.add( direction.x.mul( t ) ), alt, field.y.add( direction.z.mul( t ) ) ).toVar();
				const w = this._weather( p ).toVar();

				If( coarse, () => {

					// big steps through the empty sky, back one when they hit a cloud
					If( this._density( p, w, false ).greaterThan( 0 ), () => {

						coarse.assign( false );
						misses.assign( 0 );
						t.assign( max( t.sub( dt.mul( 2 ) ), tIn ) );

					} ).Else( () => {

						t.addAssign( dt.mul( 2 ) );

					} );

				} ).Else( () => {

					const density = this._density( p, w, true ).mul( smoothstep( MAX_DISTANCE * 0.75, MAX_DISTANCE, t ).oneMinus() ).toVar();

					If( density.greaterThan( 0.0005 ), () => {

						misses.assign( 0 );

						const hf = clamp( alt.sub( this.bottom ).div( this.top.sub( this.bottom ) ), 0, 1 ).toVar();
						const od = this._opticalDepthToSun( p, w ).toVar();
						const octaves = exp( od.negate() ).mul( p0 )
							.add( exp( od.mul( - 0.4 ) ).mul( p1 ).mul( 0.52 ) )
							.add( exp( od.mul( - 0.17 ) ).mul( p2 ).mul( 0.24 ) )
							.add( exp( od.mul( - 0.07 ) ).mul( 0.25 / Math.PI * 0.11 ) );
						const powder = mix( 1, exp( density.mul( - 7 ).sub( 0.15 ) ).oneMinus(), away.mul( 0.8 ) );

						// the cloud above shades the ambient light: dark cores, brighter fringes
						const above = this._density( p.add( vec3( 0, 240, 0 ) ), w, false );
						const occlusion = mix( 1.18, 0.55, clamp( above.mul( 1.7 ), 0, 1 ) ).mul( mix( 1, 0.8, clamp( density.mul( 1.4 ), 0, 1 ).mul( hf.oneMinus() ) ) );
						const ambient = mix( ambientBottom, ambientTop, pow( hf, 0.75 ) ).mul( occlusion );

						const deck = deckLight.mul( mix( 0.55, 1.25, hf ) ).mul( mix( 1.35, 0.6, smoothstep( 0.25, 0.75, w.b ) ) );

						// seen away from the sun a cloud is lit all over: what stands above a hollow of it shades the
						// light it scatters there too, and its heaps stand out
						const relief = mix( 1, mix( 1.12, 0.5, clamp( above.mul( 1.7 ), 0, 1 ) ), away );

						const source = sun.mul( octaves ).mul( powder ).mul( relief ).mul( optics.x ).add( ambient ).add( deck );

						// energy conserving integration ( Hillaire 2016 )
						const through = exp( density.mul( this.extinction ).mul( dt ).negate() ).toVar();
						const weight = transmittance.mul( through.oneMinus() ).toVar();
						radiance.addAssign( source.mul( weight ) );
						distSum.addAssign( weight.mul( t ) );
						weightSum.addAssign( weight );
						transmittance.mulAssign( through );

						If( transmittance.lessThan( 0.006 ), () => {

							transmittance.assign( 0 );
							Break();

						} );

					} ).Else( () => {

						misses.addAssign( 1 );

						If( misses.greaterThan( 5 ), () => {

							coarse.assign( true );

						} );

					} );

					t.addAssign( dt );

				} );

			} );

		} );

		// the air between the observer and the clouds, at the mean distance of what they scatter
		const opacity = transmittance.oneMinus();
		const air = exp( this._airExtinction.mul( distSum.div( max( weightSum, 1e-6 ) ) ).negate() );
		const sky = atmosphere.skyColor( direction ).toVar();
		const color = radiance.mul( air ).add( sky.mul( air.oneMinus() ).mul( opacity ) ).toVar();

		// the high cirrus and cirrocumulus, behind the cumulus
		const cirrus = this.cirrus;

		If( cirrus.x.add( cirrus.y ).greaterThan( 0.001 ).and( transmittance.greaterThan( 0.002 ) ), () => {

			const t = shellDistance( float( CIRRUS_ALTITUDE ), h0, max( mu, 0 ) ).toVar();
			// the winds aloft are faster: twice the drift
			const uv = this._origin.xz.add( direction.xz.mul( t ) ).add( this.drift.mul( 2 ) ).div( CIRRUS_PERIOD ).toVar();
			// a texel of the panorama seen on the layer
			const footprint = t.mul( 2 * Math.PI ).div( this._panoramaWidth ).div( max( mu, 0.08 ) );
			const lod = clamp( log2( max( footprint.div( CIRRUS_PERIOD / CIRRUS_SIZE ), 1 ) ).sub( 1 ), 0, 6 ).toVar();

			const c = this._cirrus.sample( uv ).level( lod ).rg.toVar();
			const c2 = this._cirrus.sample( uv.mul( 3 ).add( vec2( 0.31, 0.77 ) ) ).level( lod.add( 1 ) ).r;
			const veil = clamp( c.r.mul( c2.mul( 0.5 ).add( 0.75 ) ), 0, 1 ).mul( cirrus.x );
			const alpha = clamp( veil.mul( 0.85 ).add( c.g.mul( cirrus.y ).mul( 0.6 ) ), 0, 0.92 ).mul( exp( t.div( - 160000 ) ) ).toVar();

			// thin ice: a strong forward lobe, and the sky above
			const nu = dot( direction, L );
			const ice = mix( henyeyGreenstein( nu, 0.6 ), henyeyGreenstein( nu, - 0.15 ), 0.25 ).add( henyeyGreenstein( nu, 0.9 ).mul( 0.06 ) );
			const sun = this._lightColor;
			const lit = sun.mul( ice.mul( 1.35 ).add( 0.075 ) ).mul( cirrus.z ).add( atmosphere.skyColor( vec3( 0, 1, 0 ) ) );
			const haze = exp( this._airExtinction.mul( t.mul( 0.28 ) ).negate() );

			color.addAssign( lit.mul( haze ).add( sky.mul( haze.oneMinus() ) ).mul( alpha ).mul( transmittance ) );
			transmittance.mulAssign( alpha.mul( 0.9 ).oneMinus() );

		} );

		// below the horizon the sea hides the sky
		const fade = smoothstep( - 0.01, 0.0, mu );

		return vec4( color.mul( fade ), transmittance.oneMinus().mul( fade ).oneMinus() );

	}

	_createPanoramas() {

		// a change that goes on is marched in turns: a texel in each square of the stride at a frame, as many
		// marches a frame as at a resolution of 1
		const stride = Math.max( Math.round( this.panoramaTexture.image.width / PANORAMA_SIZE[ 0 ] ), 1 );
		const all = this._createPanorama( 1 );

		this._stride = stride;

		return [ all, this._createPanorama( 4 ), stride > 1 ? this._createPanorama( stride ) : all ];

	}

	_createPanorama( block ) {

		const { width, height } = this.panoramaTexture.image;
		const perRow = Math.ceil( width / block ), rows = Math.ceil( height / block );

		return Fn( () => {

			let x, y;

			if ( block > 1 ) {

				// one texel in each square of the block, the one of this._tile
				x = instanceIndex.mod( perRow ).mul( block ).add( this._tile.mod( block ) ).toVar();
				y = instanceIndex.div( perRow ).mul( block ).add( this._tile.div( block ) ).toVar();

			} else {

				x = instanceIndex.mod( width ).toVar();
				y = instanceIndex.div( width ).toVar();

			}

			const uv = vec2( x, y ).add( 0.5 ).div( vec2( width, height ) );

			// most of the panorama is behind the camera: only the azimuths it looks through ( those of the
			// reflections on the sea too ) are marched at their pace, the other blocks one round in a few of it
			const away = abs( fract( uv.x.sub( this._window.x ).add( 0.5 ) ).sub( 0.5 ) );
			const rounds = select( away.lessThanEqual( this._window.y ), this._pace, this._pace.mul( SLOW_ROUNDS ) );
			let marched = x.div( 4 ).add( y.div( 4 ).mul( 2 ) ).add( this._round ).mod( rounds ).equal( 0 );

			if ( perRow * block > width || rows * block > height ) marched = marched.and( x.lessThan( width ) ).and( y.lessThan( height ) );

			If( marched, () => {

				const direction = panoramaDirection( uv ).toVar();

				// the start of the march, shifted at every refresh
				const jitter = interleavedGradient( x, y, this._jitter );

				const history = this._history.element( y.mul( width ).add( x ) );
				const result = mix( history, this._march( direction, jitter ), this._blend ).toVar();
				history.assign( result );

				textureStore( this.panoramaTexture, uvec2( x, y ), result );

			} );

		} )().compute( perRow * rows, [ 64 ] ).setName( block === 1 ? 'Clouds panorama' : ( block === 4 ? 'Clouds panorama tile' : 'Clouds panorama turn' ) );

	}

	// ------------------------------------------------------------------ shadows

	_createShadow( tiled ) {

		const SIZE = SHADOW_SIZE;
		const STEPS = 24; // a low sun crosses the layer over kilometres: fewer and the march is noisy

		return Fn( () => {

			let x, y;

			if ( tiled ) {

				const perRow = SIZE / 4;
				x = instanceIndex.mod( perRow ).mul( 4 ).add( this._tile.mod( 4 ) ).toVar();
				y = instanceIndex.div( perRow ).mul( 4 ).add( this._tile.div( 4 ) ).toVar();

			} else {

				x = instanceIndex.mod( SIZE ).toVar();
				y = instanceIndex.div( SIZE ).toVar();

			}

			// a point of the ground at sea level, and its ray toward the light through the layer
			const xz = vec2( x, y ).add( 0.5 ).div( SIZE ).sub( 0.5 ).mul( this.shadowExtent ).toVar();
			const L = this._lightDirection;
			const ly = max( L.y, 0.05 ).toVar();
			const t0 = this.bottom.div( ly ).toVar();
			const dt = this.top.sub( this.bottom ).div( ly ).div( STEPS ).toVar();
			const depth = float( 0 ).toVar();

			// the steps shifted along the ray at every refresh and from texel to texel: a low sun crosses the layer
			// over kilometres, the steps far apart, and as the clouds drift each would find a cloud or miss it,
			// the ground flickering between light and shade; shifted, the running average below takes them all in
			const jitter = interleavedGradient( x, y, this._jitter );

			Loop( STEPS, ( { i } ) => {

				const t = t0.add( float( i ).add( jitter ).mul( dt ) ).toVar();
				const q = xz.add( this.drift ).add( L.xz.mul( t ) );
				const p = vec3( q.x, t.mul( ly ), q.y ).toVar();
				depth.addAssign( this._density( p, this._weather( p ), true ) );

			} );

			// only the light that went straight through: what the clouds scatter lights the
			// scene as the sky does, through the environment
			const history = this._shadowHistory.element( y.mul( SIZE ).add( x ) );
			const visibility = mix( history, exp( depth.mul( dt ).mul( this.extinction ).negate() ), this._shadowBlend ).toVar();
			history.assign( visibility );

			textureStore( this.shadowTexture, uvec2( x, y ), vec4( visibility, visibility, visibility, 1 ) );

		} )().compute( tiled ? SIZE * SIZE / TILES : SIZE * SIZE, [ 64 ] ).setName( tiled ? 'Clouds shadow tile' : 'Clouds shadow' );

	}

	// ------------------------------------------------------------------ nodes

	/**
	 * Returns the radiance of the sky and the clouds in a direction.
	 *
	 * @param {Node<vec3>} directionNode - World direction.
	 * @param {boolean} [showCelestial=false] - Whether to draw the sun, the moon and the stars.
	 * @param {?Node<float>} [spreadNode=null] - Angular spread of the directions, radians, for blurred reflections.
	 * @return {Node<vec3>}
	 */
	skyColor( directionNode, showCelestial = false, spreadNode = null ) {

		return Fn( () => {

			const direction = normalize( directionNode ).toVar();
			const level = spreadNode !== null ? max( log2( spreadNode.mul( this._panoramaWidth ).div( 2 * Math.PI ) ), 0 ) : 0;
			const clouds = this._panorama.sample( panoramaUv( direction ) ).level( level ).toVar();
			const color = this.atmosphere.skyColor( direction, showCelestial ).mul( clouds.a ).add( clouds.rgb ).toVar();

			// lightning lights the clouds from within
			color.addAssign( this._flash( direction ).mul( clouds.a.oneMinus() ) );

			// the rain and the mist up to the cloud base
			const distance = this.bottom.div( max( direction.y, 0.02 ) );
			color.assign( mix( color, this._hazeColor( direction ), exp( this.haze.mul( distance ).negate() ).oneMinus() ) );

			return color;

		} )();

	}

	/**
	 * The light of a lightning flash in the clouds, seen in a direction.
	 *
	 * @private
	 */
	_flash( direction ) {

		const flash = this.lightning;
		// a lobe around the strike, and the whole deck a little
		const glow = exp( dot( direction, normalize( flash.xyz ) ).sub( 1 ).mul( 9 ) ).add( 0.12 );

		return vec3( 0.8, 0.85, 1 ).mul( flash.w ).mul( glow ).mul( this.atmosphere.sunIlluminance );

	}

	/**
	 * The light of the air below the clouds in a direction. In the even light of a closed
	 * sky, a thick scattering medium takes the radiance around it: the sky and the clouds
	 * blurred over a large solid angle.
	 *
	 * @private
	 */
	_hazeColor( direction ) {

		const up = normalize( vec3( direction.x, 0.35, direction.z ) ).toVar();
		const clouds = this._ambientAt( direction ).toVar();

		return this.atmosphere.skyColor( up ).mul( clouds.a ).add( clouds.rgb ).add( this._flash( up ).mul( clouds.a.oneMinus() ) );

	}

	/**
	 * The clouds ( rgb ) and the part of the sky they leave open ( a ), averaged over a wide
	 * sector of azimuth around a direction.
	 *
	 * @private
	 */
	_ambientAt( direction ) {

		const local = this._ambient.sample( vec2( panoramaUv( direction ).x, 0.5 ) ).level( 0 );

		// toward the zenith, where all the azimuths meet, the mean of all of them
		let mean = vec4( 0 );
		for ( let i = 0; i < 8; i ++ ) mean = mean.add( this._ambient.sample( vec2( ( i + 0.5 ) / 8, 0.5 ) ).level( 0 ) );

		return mix( local, mean.div( 8 ), smoothstep( 0.3, 0.95, direction.y ) );

	}

	_createAmbient() {

		const { width, height } = this.panoramaTexture.image;
		const sector = width / AMBIENT_SIZE;
		// three sectors wide, from about 5 to 60 degrees of elevation ( v = sqrt( elevation / 90 ) )
		const COLUMNS = 16, ROWS = 24;
		const columnStep = 3 * sector / COLUMNS;
		const rowStart = Math.round( Math.sqrt( 5 / 90 ) * height );
		const rowStep = Math.floor( ( Math.round( Math.sqrt( 60 / 90 ) * height ) - rowStart ) / ROWS );

		return Fn( () => {

			const center = int( instanceIndex ).mul( sector ).add( sector / 2 ).toVar();
			const sum = vec4( 0 ).toVar();

			Loop( { start: 0, end: ROWS, type: 'int' }, { start: 0, end: COLUMNS, type: 'int' }, ( { i, j } ) => {

				const x = center.add( j.sub( COLUMNS / 2 ).mul( columnStep ) ).add( width ).mod( width );
				const y = int( rowStart ).add( i.mul( rowStep ) );
				sum.addAssign( textureLoad( this.panoramaTexture, uvec2( x, y ) ) );

			} );

			textureStore( this.ambientTexture, uvec2( instanceIndex, 0 ), sum.div( ROWS * COLUMNS ) );

		} )().compute( AMBIENT_SIZE, [ 64 ] ).setName( 'Clouds ambient' );

	}

	_createAerialPerspectiveNode() {

		return Fn( () => {

			const ap = this.atmosphere.aerialPerspective().toVar();

			const toFragment = positionWorld.sub( cameraPosition ).toVar();
			const distance = length( toFragment ).toVar();
			const direction = toFragment.div( max( distance, 1e-4 ) ).toVar();

			// where the clouds close the sky the air is lit by them rather than by the sun
			const closed = this._ambientAt( direction ).a.oneMinus();
			const hazeColor = this._hazeColor( direction ).toVar();
			const inscattered = mix( ap.rgb, hazeColor.mul( ap.a ), closed );
			const color = output.rgb.mul( ap.a.oneMinus() ).add( inscattered ).toVar();

			// the rain and the mist
			color.assign( mix( color, hazeColor, exp( this.haze.mul( distance ).negate() ).oneMinus() ) );

			return vec4( color, output.a );

		} )();

	}

	/**
	 * Post processing: the crepuscular rays, the shafts of light between the clouds, over
	 * everything in view: the sky, the sea and the land. The air in front of each pixel is
	 * sampled along the view ray; the light reaches a point of it through the clouds above it,
	 * where the line from it to the light meets their base, and the panorama holds how much
	 * they let through in that direction ( after the screen-space light shafts of Mitchell 2007,
	 * with the occluder found in the world ). Geometry against the sky on screen closes it too.
	 * The shafts run from the light, even at a low sun, and fall on the sea far out, where the
	 * air in front of it is deep.
	 *
	 * The result is the layer of the shafts alone, to composite: the light they add to each
	 * pixel, positive in the shafts, negative in the shadows between them, 0 where they do not
	 * show. It is the light of the haze in front of the pixel ( the clear sky low in its
	 * direction, as much of it as the air holds, up to `shaftDistance` ), shared out about the
	 * mean of the sky around the light: the shafts do not brighten the image as a whole, and
	 * they show over the dark sea as well as over the sky. Add it to the image of the scene,
	 * before the bloom and the exposure. See `shaftIntensity`.
	 *
	 * The air is marched in a pass of its own, at half the resolution of the screen and no more
	 * than 540 lines; the node filters it at the pixel and weighs it by the color of the scene
	 * there.
	 *
	 * ```js
	 * const scenePass = pass( scene, camera );
	 * const scenePassColor = scenePass.getTextureNode();
	 *
	 * const shafts = clouds.shaftsNode( scenePass.getTextureNode( 'depth' ), camera, scenePassColor );
	 * const color = scenePassColor.add( vec4( shafts.rgb, 0 ) );
	 * ```
	 *
	 * @param {TextureNode} depthNode - The depth of the scene.
	 * @param {Camera} camera - The camera the scene is rendered with.
	 * @param {?Node<vec4>} [colorNode=null] - The color of the scene: the shadows between the shafts darken
	 * it, its color kept, by no more than the part of it the haze holds.
	 * @return {Node<vec4>}
	 */
	shaftsNode( depthNode, camera, colorNode = null ) {

		const projectionMatrix = uniform( camera.projectionMatrix );
		const projectionMatrixInverse = uniform( camera.projectionMatrixInverse );
		const viewMatrix = uniform( camera.matrixWorldInverse );
		const worldMatrix = uniform( camera.matrixWorld );
		const far = reference( 'far', 'float', camera );

		const L = this._lightDirection;

		// the view position and the world direction of a pixel
		const viewAt = ( uv ) => getViewPosition( uv, depthNode.sample( uv ).r, projectionMatrixInverse );
		const directionOf = ( view ) => normalize( worldMatrix.mul( vec4( view, 0 ) ).xyz );

		// how much the clouds let through in a direction
		const openTo = ( direction ) => this._panorama.sample( panoramaUv( direction ) ).level( 0 ).a;

		// whether the land stands between a point of the air and the light: the line to the light marched
		// against the depth of the scene ( screen-space shadows ), in view space; what is in front of a point
		// on screen shades it only as far behind as it is thick, about half its distance, so that what is near
		// does not cast a shadow to the horizon
		const sunlit = ( point, toLight, reach, jitter ) => {

			const visible = float( 1 ).toVar();

			Loop( SHAFT_SHADOW_STEPS, ( { i } ) => {

				const u = float( i ).add( jitter ).div( SHAFT_SHADOW_STEPS ).pow( 2 ).mul( reach );
				const x = point.add( toLight.mul( u ) ).toVar();
				const clip = projectionMatrix.mul( vec4( x, 1 ) ).toVar();
				const uv = clip.xy.div( clip.w.max( 1e-6 ) ).mul( vec2( 0.5, - 0.5 ) ).add( 0.5 ).toVar();

				If( clip.w.greaterThan( 0 ).and( uv.x.greaterThan( 0 ) ).and( uv.x.lessThan( 1 ) ).and( uv.y.greaterThan( 0 ) ).and( uv.y.lessThan( 1 ) ), () => {

					const surface = getViewPosition( uv, depthNode.sample( uv ).level( 0 ).r, projectionMatrixInverse ).z.toVar();
					const behind = surface.sub( x.z ); // view z is negative ahead

					If( behind.greaterThan( 0 ).and( behind.lessThan( surface.negate().mul( 0.5 ).max( 20 ) ) ).and( surface.negate().lessThan( far.mul( 0.9 ) ) ), () => {

						visible.assign( 0 );
						Break();

					} );

				} );

			} );

			return visible;

		};

		// the mean of the sky around the light, what the shafts share the light about: the same at every
		// pixel, so it is read at the vertices
		let around = float( 0 );

		const tangent = normalize( select( abs( L.y ).greaterThan( 0.99 ), vec3( 1, 0, 0 ), vec3( L.z.negate(), 0, L.x ) ) );
		const bitangent = L.cross( tangent );

		for ( let i = 0; i < SHAFT_MEAN_STEPS; i ++ ) {

			const a = i * 2.39996; // the golden angle
			const r = SHAFT_MEAN_RADIUS * Math.sqrt( ( i + 0.5 ) / SHAFT_MEAN_STEPS );
			const d = L.add( tangent.mul( Math.cos( a ) * r ) ).add( bitangent.mul( Math.sin( a ) * r ) );

			around = around.add( this._panorama.sample( panoramaUv( normalize( vec3( d.x, d.y.max( 0.03 ), d.z ) ) ) ).level( 0 ).a );

		}

		const mean = vertexStage( around.div( SHAFT_MEAN_STEPS ).max( 0.05 ) );

		// the haze in front of a pixel ( rgb ) and how much more or less of its light than the mean
		// the clouds let through to it ( a )
		const layer = convertToTexture( Fn( () => {

			const view = viewAt( screenUV ).toVar();
			const distance = length( view ).toVar();
			const direction = directionOf( view ).toVar();

			const span = this.shaftDistance.max( 1 ).toVar();

			// the light at the height of the clouds: from just above the horizon when the sun is at it or below,
			// the light of the twilight, so that the land on the horizon stands in its way
			const light = normalize( vec3( L.x, L.y.max( 0.02 ), L.z ) ).toVar();
			const ly = light.y;
			const base = this.bottom.sub( this._origin.y ).toVar();
			const toLight = viewMatrix.mul( vec4( light, 0 ) ).xyz.toVar();
			const ray = normalize( view ).toVar();

			// the air in front of the pixel, each point of it lit through the clouds where the line from it to
			// the light meets their base, weighed by the light it scatters to the eye
			const depth = distance.min( span.mul( 4 ) ).toVar();
			// interleaved gradient noise ( Jimenez 2014 ): over any 3 × 3 texels its values are spread evenly, so
			// the tent below takes out the jitter where white noise would leave grain
			const ign = ( p ) => fract( fract( dot( p, vec2( 0.06711056, 0.00583715 ) ) ).mul( 52.9829189 ) );
			const noise = vec2( ign( screenCoordinate.xy ), ign( screenCoordinate.xy.add( vec2( 47, 17 ) ) ) ).toVar();
			const lit = vec3( 0 ).toVar();
			const land = float( 1 ).toVar();

			Loop( SHAFT_STEPS, ( { i } ) => {

				// the land in the way of the light, from a point of each stretch of a few samples ( most of the
				// cost of the shafts is this march of the depth of the scene )
				If( i.mod( SHAFT_SHADOW_STRIDE ).equal( 0 ), () => {

					const t = depth.mul( float( i ).add( noise.x.mul( SHAFT_SHADOW_STRIDE ) ) ).div( SHAFT_STEPS ).toVar();
					const reach = base.sub( direction.y.mul( t ) ).max( 0 ).div( ly ).min( SHAFT_SHADOW_REACH );

					land.assign( sunlit( ray.mul( t ), toLight, reach, noise.y ) );

				} );

				const t = depth.mul( float( i ).add( noise.x ) ).div( SHAFT_STEPS ).toVar();
				const toBase = base.sub( direction.y.mul( t ) ).max( 0 ).div( ly ).toVar();
				const cloud = normalize( direction.mul( t ).add( light.mul( toBase ) ) );
				const w = exp( t.div( span ).negate() );

				// the shadow of the Earth: below the horizon the sun lights only the air above the dip of the
				// horizon from it, √( 2 h / R )
				const height = this._origin.y.add( direction.y.mul( t ) ).max( 0 );
				const dip = sqrt( height.mul( 2 / EARTH_RADIUS ) );
				const day = smoothstep( dip.negate().sub( 0.004 ), dip.negate().add( 0.004 ), L.y );

				const open = openTo( cloud ).mul( land ).mul( day );

				lit.addAssign( vec3( open, 1, day ).mul( w ) );

			} );

			// in the sunlit air alone: the shadow of the Earth is in the color of the sky already
			const sunlitAir = lit.z.div( lit.y.max( 1e-6 ) ).toVar();
			const open = lit.x.div( lit.z.max( 1e-6 ) );

			// the light of the haze in front of the pixel: the clear sky low in its direction, the glow about the
			// light and all, as much of it as the air holds and the clouds let through on the whole; never
			// more than the pixel has
			const low = normalize( vec3( direction.x, direction.y.max( 0.02 ), direction.z ) );
			const haze = this.atmosphere.skyColor( low ).mul( exp( distance.div( span ).negate() ).oneMinus() ).mul( mean );

			// shared out about the mean: more of it in the shafts, less in the shadows between them
			const shaft = open.div( mean ).min( SHAFT_MAX_RATIO ).sub( 1 ).mul( smoothstep( 0, 0.05, sunlitAir ) );

			return vec4( haze, shaft );

		} )(), null, null, { resolutionScale: 0.5 } );

		this._shaftLayers.push( layer );

		return Fn( () => {

			// a tent of 3 × 3 texels takes out most of the grain of the jittered samples
			const texel = vec2( 1 ).div( vec2( textureSize( layer ) ) ).toVar();
			const sum = vec4( 0 ).toVar();

			for ( let y = - 1; y <= 1; y ++ ) {

				for ( let x = - 1; x <= 1; x ++ ) {

					const w = ( 2 - Math.abs( x ) ) * ( 2 - Math.abs( y ) ) / 16;
					sum.addAssign( layer.sample( screenUV.add( texel.mul( vec2( x, y ) ) ) ).mul( w ) );

				}

			}

			const haze = sum.rgb;
			const shaft = sum.a;
			const share = this.shaftIntensity.mul( SHAFT_SHARE ).toVar();

			if ( colorNode === null ) return vec4( haze.mul( shaft.max( 0 ).mul( share ).add( shaft.min( 0 ).mul( share.min( 1 ) ) ) ), 1 );

			// the air in front of the pixel cannot hold more light than the pixel has, the aerial perspective of
			// the land in it: in front of a dark mountain, little; so the shafts add the light of the haze and
			// the shadows take away a part of the light of the pixel, its color kept, both never more than the
			// pixel holds of the haze
			const color = colorNode.rgb.max( 0 ).toVar();
			const ratio = luminance( haze ).div( luminance( color ).max( 1e-9 ) ).toVar();
			const added = haze.mul( shaft.max( 0 ) ).mul( share ).div( ratio.max( 1 ) );
			const taken = color.mul( shaft.min( 0 ) ).mul( share.min( 1 ) ).mul( ratio.min( 1 ) );

			return vec4( added.add( taken ), 1 );

		} )();

	}

	/**
	 * Visibility of the key light through the clouds at a world position, 0..1: the shadows
	 * of the clouds, for the `colorNode` of the sun light ( the moon's at night, see
	 * `Atmosphere.getDirectLight()` ). It is the light that comes straight from the disc;
	 * the light the clouds scatter is diffuse, and reaches
	 * the scene through the sky, as an environment map of `getEnvironmentScene()`.
	 *
	 * @param {Node<vec3>} positionNode - World position.
	 * @return {Node<float>}
	 */
	shadowNode( positionNode ) {

		return Fn( () => {

			const L = this._lightDirection;
			// the map holds the shadows at sea level: follow the light down to it
			const xz = positionNode.xz.sub( L.xz.mul( positionNode.y.div( max( L.y, 0.05 ) ) ) );
			const uv = xz.div( this.shadowExtent ).add( 0.5 ).toVar();
			const visibility = this._shadow.sample( uv ).level( 0 ).r;
			const edge = max( abs( uv.x.sub( 0.5 ) ), abs( uv.y.sub( 0.5 ) ) );

			// beyond the map: the part of the sky the clouds leave open toward the sun
			const open = this._ambientAt( L ).a;

			return mix( visibility, open, smoothstep( 0.4, 0.5, edge ) );

		} )();

	}

	// ------------------------------------------------------------------ update

	/**
	 * Sets the scale of the panorama the clouds are marched into: 1 is 2048 × 512 texels, about
	 * 0.18 degrees each, as wide as four pixels of a full HD screen. The cost of the clouds
	 * goes with the number of its texels, not with the size of the screen; the panorama is
	 * marched afresh at the next `update()`.
	 *
	 * @param {number} resolution - The scale, 0.25 and up.
	 */
	setResolution( resolution ) {

		const [ width, height ] = panoramaSize( resolution );

		this._resolution = resolution;

		if ( width === this.panoramaTexture.image.width ) return;

		this.panoramaTexture.setSize( width, height );
		this._panoramaWidth.value = width;

		this._history.dispose();
		this._history = instancedArray( width * height, 'vec4' ).setName( 'cloudsHistory' );

		for ( const node of new Set( [ ...this._panoramaCompute, this._ambientCompute ] ) ) node.dispose();
		this._panoramaCompute = this._createPanoramas();
		this._ambientCompute = this._createAmbient();

		this._key = ''; // refresh everything

	}

	/**
	 * Returns the scale of the panorama, see `setResolution()`.
	 *
	 * @return {number}
	 */
	getResolution() {

		return this._resolution;

	}

	/**
	 * Updates the clouds for a camera. Call once per frame, after `atmosphere.update()`.
	 *
	 * @param {Renderer} renderer - The renderer.
	 * @param {Camera} camera - The camera.
	 * @param {number} delta - Seconds since the last frame.
	 */
	update( renderer, camera, delta ) {

		if ( this._needsNoise ) {

			renderer.compute( this._noiseCompute );
			renderer.compute( this._detailCompute );
			renderer.compute( this._cirrusCompute );
			renderer.compute( this._weatherCompute );
			this._needsNoise = false;

			renderer.getArrayBufferAsync( this._weatherBuffer.value ).then( ( buffer ) => {

				const values = new Float32Array( buffer );
				const pixels = this.weatherTexture.image.data;
				for ( let i = 0; i < pixels.length; i ++ ) pixels[ i ] = Math.round( Math.min( Math.max( values[ i ], 0 ), 1 ) * 255 );

				// coverage and type spread evenly over 0..1
				equalise( pixels, 0 );
				equalise( pixels, 1 );

				this.weatherTexture.needsUpdate = true;
				this._key = ''; // refresh everything

			} );

		}

		// the sun, or the moon once the sun has set for the clouds, in the middle of the layer
		const atmosphere = this.atmosphere;
		const altitude = ( this.bottom.value + this.top.value ) * 0.5;
		atmosphere.getDirectLight( altitude, this._lightDirection.value, this._lightColor.value );

		const key = [
			this._lightDirection.value.toArray(), this._lightColor.value.toArray(), atmosphere.sunDirection.value.toArray(), atmosphere.moonDirection.value.toArray(),
			atmosphere.sunIlluminance.value.toArray(), atmosphere._getParametersKey(), this.bottom.value, this.top.value, this.coverage.value, this.extinction.value,
			this.cloudType.value, this.erosion.value, this.density.value, this.flatness.value, this.cirrus.value.toArray()
		].join();

		const changed = key !== this._key;
		// a change that goes on ( a transition of the weather, a slider ) is followed by the whole
		// panorama at every frame, and it is refreshed afresh once it settles
		const continuous = changed && this._changing;
		this._changing = changed;
		this._key = key;

		if ( changed ) {

			// the heavier the sky, the less light comes straight from the sun and the greyer the rest
			const coverage = this.coverage.value;
			this._heaps.value = interpolate( HEAPS, coverage );
			const overcast = MathUtils.smoothstep( coverage, 0.6, 1 );

			this._optics.value.set(
				SUN_GAIN * ( 1 - 0.75 * overcast ),
				AMBIENT_GAIN * ( 1 - 0.5 * MathUtils.smoothstep( coverage, 0.5, 1 ) ) / Math.sqrt( Math.max( this.density.value, 1 ) ),
				this.flatness.value * 0.15,
				overcast * 0.85
			);

			// the air below the clouds
			const h = this.bottom.value * 0.5 * atmosphere.kilometersPerUnit;
			const rayleigh = Math.exp( - h / atmosphere.rayleighScaleHeight.value ) * atmosphere.kilometersPerUnit;
			const mie = ( atmosphere.mieScattering.value + atmosphere.mieAbsorption.value ) * Math.exp( - h / atmosphere.mieScaleHeight.value ) * atmosphere.kilometersPerUnit;
			this._airExtinction.value.copy( atmosphere.rayleighScattering.value ).multiplyScalar( rayleigh ).addScalar( mie );

		}

		// the clouds drift with the wind; all the fields repeat every DRIFT_PERIOD
		const drift = this.drift.value;
		drift.addScaledVector( this.wind, - delta );
		drift.set( drift.x % DRIFT_PERIOD, drift.y % DRIFT_PERIOD );

		// and change as they do: the small shapes rise, the offsets wrap with the noise
		for ( let i = 0; i < 2; i ++ ) {

			const rise = this._rise[ i ].value.addScaledVector( RISE[ i ], delta * this.evolution );
			rise.set( rise.x % 1, rise.y % 1, rise.z % 1 );

		}

		// the shafts: at half the resolution of the screen, and no more than their lines
		if ( this._shaftLayers.length > 0 ) {

			const scale = Math.min( SHAFT_LINES / renderer.getDrawingBufferSize( _size ).y, 0.5 );

			for ( const layer of this._shaftLayers ) layer.setResolutionScale( scale );

		}

		camera.updateMatrixWorld();
		this._origin.value.setFromMatrixPosition( camera.matrixWorld );
		this._origin.value.y = Math.min( Math.max( this._origin.value.y, 0 ), this.bottom.value - 1 );

		// a change at once: all of the panorama, in this frame. A change that goes on is followed in turns, a
		// texel in each square of the stride at a frame, and so are the few frames it takes to settle after it,
		// all around then ( at once it would be a frame several times as long )
		const refresh = changed && ! continuous;
		const stride = this._stride;

		if ( changed ) this._settling = continuous ? 3 * stride * stride * this._rounds : 0;

		const settling = ! changed && this._settling > 0;
		const following = continuous || settling;

		if ( settling ) this._settling --;

		// the texels of the panorama marched in this frame
		const frame = this._frame ++;
		const turns = refresh ? 1 : ( following ? stride * stride : TILES );

		this._tile.value = following ? frame % turns : ( refresh ? 0 : TILE_ORDER[ frame % TILES ] );
		this._round.value = frame / turns | 0;

		if ( refresh || settling ) this._window.value.set( 0.5, 1 ); // all of it
		else setAzimuthWindow( camera, this._window.value );

		// the tiles refresh the sky in view over the time of TILES frames at 60 a second, which follows the
		// drift of the clouds, and a change that goes on over that of its turns: at a higher frame rate a
		// block waits rounds, and a frame marches fewer
		this._frameTime += ( Math.min( Math.max( delta, 1 / 480 ), 0.1 ) - this._frameTime ) * 0.05;

		const rounds = 1 / ( 60 * this._frameTime );

		if ( Math.abs( rounds - this._rounds ) > 0.6 ) this._rounds = Math.max( Math.round( rounds ), 1 );

		this._pace.value = refresh ? 1 : this._rounds;

		if ( refresh ) {

			// a running average of a few jittered marches at once
			for ( let i = 0; i < 2; i ++ ) {

				this._jitter.value = ( i * 0.618034 ) % 1;
				this._blend.value = 1 / ( i + 1 );
				renderer.compute( this._panoramaCompute[ 0 ] );

			}

			this._shadowBlend.value = 1;
			renderer.compute( this._shadowCompute[ 0 ] );
			renderer.compute( this._ambientCompute );

		} else if ( following ) {

			// not the tiles, whose texels, refreshed over many frames, would tell of different skies: a pattern
			// of them in the sky, and on the ground a shade that comes in steps; a short running average of a
			// march at each turn
			this._jitter.value = ( this._frame * 0.618034 ) % 1;
			this._blend.value = 0.5;
			this._shadowBlend.value = 0.15; // the shade, longer: the steps of a few frames together
			renderer.compute( this._panoramaCompute[ 2 ] );

			// the shade, as often as at 60 frames a second
			if ( frame % this._rounds === 0 ) renderer.compute( this._shadowCompute[ 0 ] );

			renderer.compute( this._ambientCompute );

		} else {

			this._jitter.value = ( ( this._frame / TILES | 0 ) * 0.618034 ) % 1;
			this._blend.value = 0.25;
			// a texel of the shadows covers tens of metres of the ground, all that is near the camera: a long
			// average ( about 2 s, the clouds drift ~10 m ) or the whole ground flickers at each refresh
			this._shadowBlend.value = 0.15;
			renderer.compute( this._panoramaCompute[ 1 ] );
			renderer.compute( this._shadowCompute[ 1 ] );
			renderer.compute( this._ambientCompute );

		}

	}

	/**
	 * A scene that only contains the sky and the clouds, without the sun and the moon, for an
	 * environment map: `pmremGenerator.fromScene( clouds.getEnvironmentScene() )`.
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
	 * Frees the GPU resources.
	 */
	dispose() {

		this.noiseTexture.dispose();
		this.detailTexture.dispose();
		this.weatherTexture.dispose();
		this._weatherBuffer.dispose();
		this.panoramaTexture.dispose();
		this._history.dispose();
		this._shadowHistory.dispose();
		this.shadowTexture.dispose();
		this.ambientTexture.dispose();
		this.cirrusTexture.dispose();

		for ( const layer of this._shaftLayers ) layer.dispose();

		for ( const node of new Set( [ this._noiseCompute, this._detailCompute, this._weatherCompute, this._cirrusCompute, ...this._panoramaCompute, ...this._shadowCompute, this._ambientCompute ] ) ) node.dispose();

		if ( this._environmentScene !== null ) {

			const mesh = this._environmentScene.children[ 0 ];
			mesh.geometry.dispose();
			mesh.material.dispose();

		}

	}

}

// ---------------------------------------------------------------------- helpers

const henyeyGreenstein = ( cosTheta, g ) => {

	const g2 = g * g;
	const denom = cosTheta.mul( - 2 * g ).add( 1 + g2 );
	return float( ( 1 - g2 ) / ( 4 * Math.PI ) ).div( denom.mul( sqrt( denom ) ) );

};

/** Distance along a ray from altitude h0 at zenith cosine mu to altitude top > h0, over a curved Earth. */
function interpolate( table, x ) {

	if ( x <= table[ 0 ][ 0 ] ) return table[ 0 ][ 1 ];

	for ( let i = 1; i < table.length; i ++ ) {

		const [ x1, y1 ] = table[ i ], [ x0, y0 ] = table[ i - 1 ];
		if ( x <= x1 ) return y0 + ( y1 - y0 ) * ( x - x0 ) / ( x1 - x0 );

	}

	return table[ table.length - 1 ][ 1 ];

}

const shellDistance = ( top, h0, mu ) => {

	const c = top.sub( h0 ).mul( top.add( h0 ).add( 2 * EARTH_RADIUS ) );
	const b = h0.add( EARTH_RADIUS ).mul( mu );
	return c.div( b.add( sqrt( b.mul( b ).add( c ) ) ) );

};

// panorama of the upper hemisphere: u = azimuth, v = sqrt( elevation / 90 degrees ): many rows near the horizon, where the clouds are far and small,
// and still a fine step at the zenith, where all the columns meet
const panoramaUv = ( d ) => vec2( atan( d.z, d.x ).div( 2 * Math.PI ).add( 0.5 ), sqrt( asin( clamp( d.y, 0, 1 ) ).div( Math.PI / 2 ) ) );

const panoramaDirection = ( uv ) => {

	const elevation = uv.y.mul( uv.y ).mul( Math.PI / 2 ).toVar();
	const phi = uv.x.sub( 0.5 ).mul( 2 * Math.PI );
	const s = cos( elevation );
	return vec3( cos( phi ).mul( s ), sin( elevation ), sin( phi ).mul( s ) );

};

// the size of the panorama at a resolution: the width a multiple of the sectors of the ambient light ( and of the
// blocks of the tiles ), the height a quarter of it
const panoramaSize = ( resolution ) => {

	const width = Math.max( Math.round( PANORAMA_SIZE[ 0 ] * resolution / AMBIENT_SIZE ), 4 ) * AMBIENT_SIZE;
	return [ width, width * PANORAMA_SIZE[ 1 ] / PANORAMA_SIZE[ 0 ] ];

};

const _direction = /*@__PURE__*/ new Vector3();
const _size = /*@__PURE__*/ new Vector2();

// The azimuths a camera looks through, for the panorama: x = the centre, y = half the width, in turns ( 0.5 and
// more is all of them ). The azimuths around the border of the view: the widest away from its centre, or all
// of them when the border goes around the zenith or the nadir ( the zenith of the reflections ).
function setAzimuthWindow( camera, target ) {

	if ( camera.isPerspectiveCamera !== true ) return target.set( 0.5, 1 );

	const azimuth = ( x, y ) => {

		_direction.set( x, y, 0.5 ).applyMatrix4( camera.projectionMatrixInverse ).transformDirection( camera.matrixWorld );
		return Math.atan2( _direction.z, _direction.x );

	};

	const wrap = ( angle ) => angle - Math.round( angle / ( 2 * Math.PI ) ) * 2 * Math.PI;

	const centre = azimuth( 0, 0 );
	let previous = 0, turn = 0, reach = 0;

	for ( let i = 0; i <= 16; i ++ ) {

		const side = ( i >> 2 ) % 4, f = ( i % 4 ) / 2 - 1;
		const x = side === 0 ? f : side === 1 ? 1 : side === 2 ? - f : - 1;
		const y = side === 0 ? - 1 : side === 1 ? f : side === 2 ? 1 : - f;
		const a = wrap( azimuth( x, y ) - centre );

		if ( i > 0 ) turn += wrap( a - previous );

		previous = a;
		reach = Math.max( reach, Math.abs( a ) );

	}

	// a margin, for the spread of the reflections and a camera that turns
	return target.set( centre / ( 2 * Math.PI ) + 0.5, Math.abs( turn ) > Math.PI ? 1 : reach / ( 2 * Math.PI ) * 1.15 + 0.03 );

}

// interleaved gradient noise ( Jimenez 2014 ) of a texel, 0..1, shifted by an offset
const interleavedGradient = ( x, y, offset ) => fract( fract( dot( vec2( x, y ), vec2( 0.06711056, 0.00583715 ) ) ).mul( 52.9829189 ).add( offset ) );

function createTexture( width, height, name ) {

	const t = new StorageTexture( width, height );
	t.type = HalfFloatType;
	t.format = RGBAFormat;
	t.wrapS = t.wrapT = ClampToEdgeWrapping;
	t.magFilter = t.minFilter = LinearFilter;
	t.generateMipmaps = false;
	t.name = name;

	return t;

}

// ---------------------------------------------------------------------- noise

/** PCG hash (Jarzynski and Olano 2020). */
const pcg = ( v ) => {

	const state = v.mul( uint( 747796405 ) ).add( uint( 2891336453 ) );
	const word = state.shiftRight( state.shiftRight( uint( 28 ) ).add( uint( 4 ) ) ).bitXor( state ).mul( uint( 277803737 ) );
	return word.shiftRight( uint( 22 ) ).bitXor( word );

};

/** Three random numbers in [ 0, 1 ) for a lattice cell. */
const hash3 = ( cell, salt ) => {

	const h = pcg( cell.x.add( pcg( cell.y.add( pcg( cell.z.add( uint( salt ) ) ) ) ) ) ).toVar();
	const h2 = pcg( h ).toVar();
	const h3 = pcg( h2 );

	return vec3( float( h.shiftRight( uint( 8 ) ) ), float( h2.shiftRight( uint( 8 ) ) ), float( h3.shiftRight( uint( 8 ) ) ) ).div( 16777216 );

};

/** The lattice cell i + offset, wrapped to the period. */
const wrapCell = ( i, offset, period ) => uvec3( i.add( offset ).add( period ).mod( period ) );

/** Gradient noise that tiles with a period of `cells` over [ 0, 1 ), about -1..1. */
const tilingPerlin = ( p, cells, salt ) => {

	const q = p.mul( cells );
	const i = floor( q ).toVar(), f = fract( q ).toVar();
	const u = f.mul( f ).mul( f ).mul( f.mul( f.mul( 6 ).sub( 15 ) ).add( 10 ) ).toVar();

	const corner = ( x, y, z ) => {

		const g = hash3( wrapCell( i, vec3( x, y, z ), cells ), salt ).mul( 2 ).sub( 1 );
		return dot( g, f.sub( vec3( x, y, z ) ) );

	};

	return mix(
		mix( mix( corner( 0, 0, 0 ), corner( 1, 0, 0 ), u.x ), mix( corner( 0, 1, 0 ), corner( 1, 1, 0 ), u.x ), u.y ),
		mix( mix( corner( 0, 0, 1 ), corner( 1, 0, 1 ), u.x ), mix( corner( 0, 1, 1 ), corner( 1, 1, 1 ), u.x ), u.y ),
		u.z
	);

};

/** Inverted distance to the nearest feature point, tiling with `cells` cells over [ 0, 1 ). */
const tilingWorley = ( p, cells, salt ) => {

	const q = p.mul( cells );
	const i = floor( q ).toVar(), f = fract( q ).toVar();
	const nearest = float( 4 ).toVar();

	Loop( { start: - 1, end: 2, type: 'int' }, { start: - 1, end: 2, type: 'int' }, { start: - 1, end: 2, type: 'int' }, ( { i: x, j: y, k: z } ) => {

		const offset = vec3( x, y, z );
		const d = offset.add( hash3( wrapCell( i, offset, cells ), salt ) ).sub( f );
		nearest.assign( min( nearest, dot( d, d ) ) );

	} );

	return clamp( sqrt( nearest ), 0, 1 ).oneMinus();

};

/**
 * The noise of the clouds, tiling, computed once: r = Perlin-Worley, g, b, a = Worley
 * octaves of increasing frequency ( Schneider 2015 ).
 */
function createNoise( target ) {

	const SIZE = NOISE_SIZE;

	return Fn( () => {

		const x = instanceIndex.mod( SIZE ), y = instanceIndex.div( SIZE ).mod( SIZE ), z = instanceIndex.div( SIZE * SIZE );
		const p = vec3( x, y, z ).add( 0.5 ).div( SIZE ).toVar();

		const w4 = tilingWorley( p, 4, 11 ).toVar();
		const w8 = tilingWorley( p, 8, 23 ).toVar();
		const w16 = tilingWorley( p, 16, 37 ).toVar();
		const w32 = tilingWorley( p, 32, 41 ).toVar();
		const w64 = tilingWorley( p, 64, 53 ).toVar();

		const perlin = tilingPerlin( p, 4, 61 ).add( tilingPerlin( p, 8, 67 ).mul( 0.5 ) ).add( tilingPerlin( p, 16, 71 ).mul( 0.25 ) ).mul( 0.7 ).add( 0.5 );
		const worley = w4.mul( 0.625 ).add( w8.mul( 0.25 ) ).add( w16.mul( 0.125 ) );

		// Perlin-Worley: Perlin noise remapped above the Worley floor
		const perlinWorley = clamp( worley.add( clamp( perlin, 0, 1 ).mul( worley.oneMinus() ) ).sub( 0.25 ).div( 0.75 ), 0, 1 );

		textureStore( target, uvec3( x, y, z ), vec4(
			perlinWorley,
			worley,
			w8.mul( 0.625 ).add( w16.mul( 0.25 ) ).add( w32.mul( 0.125 ) ),
			w16.mul( 0.625 ).add( w32.mul( 0.25 ) ).add( w64.mul( 0.125 ) )
		) );

	} )().compute( SIZE * SIZE * SIZE, [ 64 ] ).setName( 'Clouds noise' );

}

/** 2D gradient noise that tiles with periods of `cells` ( x, y ) over [ 0, 1 ), about -1..1. */
const tilingPerlin2 = ( p, cells, salt ) => {

	const period = vec2( cells[ 0 ], cells[ 1 ] );
	const q = p.mul( period );
	const i = floor( q ).toVar(), f = fract( q ).toVar();
	const u = f.mul( f ).mul( f ).mul( f.mul( f.mul( 6 ).sub( 15 ) ).add( 10 ) ).toVar();

	const corner = ( x, y ) => {

		const cell = i.add( vec2( x, y ) ).add( period ).mod( period );
		const g = hash3( uvec3( cell.x, cell.y, 0 ), salt ).xy.mul( 2 ).sub( 1 );
		return dot( g, f.sub( vec2( x, y ) ) );

	};

	return mix( mix( corner( 0, 0 ), corner( 1, 0 ), u.x ), mix( corner( 0, 1 ), corner( 1, 1 ), u.x ), u.y ).mul( 1.41 );

};

/** Octaves of tilingPerlin2, about -1..1. */
const tilingFbm2 = ( p, cells, salt, octaves ) => {

	let sum = float( 0 ), amplitude = 0.5, norm = 0;

	for ( let i = 0; i < octaves; i ++ ) {

		sum = sum.add( tilingPerlin2( p, [ cells[ 0 ] << i, cells[ 1 ] << i ], salt + i * 7 ).mul( amplitude ) );
		norm += amplitude;
		amplitude *= 0.5;

	}

	return sum.div( norm );

};

/** 2D inverted distance to the nearest feature point, tiling with `cells` cells over [ 0, 1 ). */
const tilingWorley2 = ( p, cells, salt ) => {

	const q = p.mul( cells );
	const i = floor( q ).toVar(), f = fract( q ).toVar();
	const nearest = float( 4 ).toVar();

	Loop( { start: - 1, end: 2, type: 'int' }, { start: - 1, end: 2, type: 'int' }, ( { i: x, j: y } ) => {

		const offset = vec2( x, y );
		const cell = i.add( offset ).add( cells ).mod( cells );
		const d = offset.add( hash3( uvec3( cell.x, cell.y, 0 ), salt ).xy ).sub( f );
		nearest.assign( min( nearest, dot( d, d ) ) );

	} );

	return clamp( sqrt( nearest ), 0, 1 ).oneMinus();

};

/** Octaves of tilingWorley: cells, twice and four times as many. */
const tilingWorleyFbm = ( p, cells, salt ) => tilingWorley( p, cells, salt ).mul( 0.625 ).add( tilingWorley( p, cells * 2, salt + 1 ).mul( 0.25 ) ).add( tilingWorley( p, cells * 4, salt + 2 ).mul( 0.125 ) );

/** The small noise that erodes the edges, tiling, computed once: Worley octaves ( r, g, b ). */
function createDetail( target ) {

	const SIZE = DETAIL_SIZE;

	return Fn( () => {

		const x = instanceIndex.mod( SIZE ), y = instanceIndex.div( SIZE ).mod( SIZE ), z = instanceIndex.div( SIZE * SIZE );
		const p = vec3( x, y, z ).add( 0.5 ).div( SIZE ).toVar();

		textureStore( target, uvec3( x, y, z ), vec4(
			tilingWorleyFbm( p, 2, 101 ),
			tilingWorleyFbm( p, 4, 111 ),
			tilingWorley( p, 8, 121 ).mul( 0.75 ).add( tilingWorley( p, 16, 131 ).mul( 0.25 ) ),
			1
		) );

	} )().compute( SIZE * SIZE * SIZE, [ 64 ] ).setName( 'Clouds detail' );

}

/**
 * The weather, tiling, computed once into a buffer that the CPU equalises: coverage
 * ( clusters of cumulus cells ), cloud type, deck and grain.
 */
function createWeather( buffer ) {

	const SIZE = WEATHER_SIZE;

	return Fn( () => {

		const x = instanceIndex.mod( SIZE ), y = instanceIndex.div( SIZE );
		const p = vec2( x, y ).add( 0.5 ).div( SIZE ).toVar();

		const warp = vec2( tilingPerlin2( p, [ 12, 12 ], 31 ), tilingPerlin2( p, [ 12, 12 ], 47 ) ).mul( 0.018 );
		const q = p.add( warp ).toVar();
		const cluster = tilingFbm2( q, [ 5, 5 ], 1, 4 ).mul( 0.5 ).add( 0.5 );
		const cells = tilingWorley2( q, 17, 5 );
		const small = tilingWorley2( q.add( 0.37 ), 34, 11 );

		buffer.element( instanceIndex ).assign( vec4(
			cluster.mul( 0.55 ).add( cells.mul( 0.32 ) ).add( small.mul( 0.13 ) ),
			tilingFbm2( p, [ 7, 7 ], 3, 4 ).mul( 0.5 ).add( 0.5 ),
			tilingFbm2( q, [ 4, 4 ], 9, 6 ).mul( 0.5 ).add( 0.5 ),
			tilingFbm2( p, [ 32, 32 ], 13, 3 ).mul( 0.5 ).add( 0.5 )
		) );

	} )().compute( SIZE * SIZE, [ 64 ] ).setName( 'Clouds weather' );

}

/** Spreads the 8-bit histogram of one channel evenly over 0..255. */
function equalise( pixels, channel ) {

	const count = pixels.length / 4;
	const histogram = new Float64Array( 256 );
	for ( let i = 0; i < count; i ++ ) histogram[ pixels[ i * 4 + channel ] ] ++;

	const remap = new Uint8Array( 256 );
	let below = 0;

	for ( let v = 0; v < 256; v ++ ) {

		remap[ v ] = Math.round( ( below + histogram[ v ] * 0.5 ) / count * 255 );
		below += histogram[ v ];

	}

	for ( let i = 0; i < count; i ++ ) pixels[ i * 4 + channel ] = remap[ pixels[ i * 4 + channel ] ];

}

/**
 * The high clouds, tiling, computed once ( after Horizon Drive ): r = cirrus, fibres
 * stretched along x in drifting patches, over a faint veil; g = cirrocumulus, fine
 * ripples of cells.
 */
function createCirrus( target ) {

	const SIZE = CIRRUS_SIZE;

	return Fn( () => {

		const x = instanceIndex.mod( SIZE ), y = instanceIndex.div( SIZE );
		const p = vec2( x, y ).add( 0.5 ).div( SIZE ).toVar();

		const warp = vec2( tilingFbm2( p, [ 3, 3 ], 21, 4 ), tilingFbm2( p, [ 3, 3 ], 33, 4 ) ).toVar();
		const q = p.add( warp.mul( 0.045 ) ).toVar();

		// fibres: ridged noise, long along x
		let fibres = float( 0 );
		let amplitude = 0.5;

		for ( let i = 0; i < 5; i ++ ) {

			const n = tilingPerlin2( q.add( warp.mul( 0.012 * i ) ), [ 4 << i, 26 << i ], 40 + i );
			fibres = fibres.add( pow( abs( n ).oneMinus(), 3 ).mul( amplitude ) );
			amplitude *= 0.55;

		}

		fibres = fibres.div( 1.05 );

		const patches = smoothstep( - 0.25, 0.5, tilingFbm2( p.add( warp.mul( 0.04 ) ), [ 3, 3 ], 55, 5 ) );
		const veil = tilingFbm2( q, [ 2, 9 ], 61, 5 ).mul( 0.5 ).add( 0.5 );
		const cirrus = clamp( patches.mul( smoothstep( 0.34, 0.92, fibres ).mul( 0.9 ).add( smoothstep( 0.45, 0.85, veil ).mul( 0.35 ) ) ), 0, 1 );

		const ripple = abs( tilingPerlin2( q.add( warp.mul( 0.05 ) ), [ 40, 90 ], 71 ) ).oneMinus();
		const field = smoothstep( 0.05, 0.55, tilingFbm2( p.add( 0.31 ), [ 4, 4 ], 77, 4 ) );
		const rq = q.add( vec2( tilingPerlin2( p, [ 48, 48 ], 91 ), tilingPerlin2( p, [ 48, 48 ], 97 ) ).mul( 0.006 ) );
		const grain = tilingFbm2( p, [ 24, 24 ], 101, 3 );
		const cirrocumulus = field.mul( smoothstep( 0.58, 1.05, tilingWorley2( rq, 88, 83 ).mul( 0.75 ).add( ripple.mul( 0.35 ) ).add( grain.mul( 0.22 ) ) ) );

		textureStore( target, uvec2( x, y ), vec4( cirrus, cirrocumulus, 0, 1 ) );

	} )().compute( SIZE * SIZE, [ 64 ] ).setName( 'Clouds cirrus' );

}

export { Clouds };
