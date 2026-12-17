import * as THREE from 'three/webgpu';
import {
	Discard, Fn, If, PI, atan, atomicAdd, atomicLoad, atomicStore, cameraFar, cameraNear, cameraPosition, cameraProjectionMatrix, cameraViewMatrix, clamp, cos, dot, exp, float, floor, fract, fwidth, hash,
	instanceIndex, instancedArray, ivec3, length, linearDepth, max, mix, mrt, mx_noise_vec3, normalize, positionView, positionWorld, pow, screenSize, screenUV, sin, smoothstep, sqrt, step, texture, texture3D,
	textureStore, time, uint, uniform, uv, uvec3, vec2, vec3, varying, vec4, viewportDepthTexture
} from 'three/tsl';

const SHUTTER = 1 / 250; // s: a droplet is drawn as the streak it makes in that time
const MIN_PIXELS = 1.5; // a droplet smaller than this on screen is drawn this large, as much fainter

const GRAVITY = 9.81;
const MAX_BURST = 1024; // particles one emission writes at most
const PUFF_SIZE = 256; // texels of a map of a puff, each way

// the grid of the density of all the puffs about the car, and the light that gets through it to each cell
const GRID = [ 48, 24, 48 ];
const CELL = 0.5; // m
const CELLS = GRID[ 0 ] * GRID[ 1 ] * GRID[ 2 ];
const FIXED = 4096; // fixed point of the density, for the atomic sums
const SHADOW_STEPS = 20; // cells toward the sun
const SKY_STEPS = 8; // cells up

// The kinds of particles: how they move and how they look. rise: the vertical acceleration, m/s²; turbulence: the
// speed the eddies of the air give, m/s; density: the optical depth through the middle of a puff at birth
const DROPLETS = {
	count: 32768,
	drag: 0.3, // 1/s, of the air on a droplet
	rise: - GRAVITY,
	turbulence: 0,
	life: [ 0.8, 1.8 ], // s
	size: [ 0.004, 0.014 ], // m, across
	scale: 1.75, // of the size, as tuned
	albedo: new THREE.Color( 0.95, 0.97, 0.98 ),
	opacity: 1,
	scattering: 0.8, // of the phase: droplets throw the light forward, they light up against the sun
	ground: 0.08, // the albedo under them, the sea
	water: true
};

// sheets of spray: many droplets that leave together, drawn as a map of droplets in one sprite
const SHEETS = {
	count: 6144,
	drag: 0.5,
	rise: - GRAVITY,
	turbulence: 0,
	life: [ 0.6, 1.4 ],
	size: [ 0.2, 0.45 ],
	growth: 0.9, // m/s: the sheet breaks up and spreads
	droplet: [ 0.002, 0.006 ], // m, the radius of its droplets
	cells: 0.8, // the share of the cells of the map that hold a droplet, at the middle
	albedo: new THREE.Color( 0.95, 0.97, 0.98 ),
	opacity: 1,
	scattering: 0.8,
	ground: 0.08,
	water: true
};

// grains of sand thrown by the wheels, one by one, and in sheets of them with openings between ( as the water )
const GRAINS = {
	count: 16384,
	drag: 0.6,
	rise: - GRAVITY,
	turbulence: 0,
	life: [ 0.3, 0.8 ],
	size: [ 0.0015, 0.004 ],
	albedo: new THREE.Color( 0.72, 0.62, 0.48 ),
	opacity: 1,
	scattering: 0.2,
	ground: 0.55,
	water: false
};

const SAND_SHEETS = {
	count: 4096,
	drag: 1.2,
	rise: - GRAVITY * 0.8,
	turbulence: 0,
	life: [ 0.3, 0.8 ],
	size: [ 0.25, 0.5 ],
	growth: 1.1,
	droplet: [ 0.0008, 0.0025 ],
	cells: 0.9,
	albedo: new THREE.Color( 0.72, 0.62, 0.48 ),
	opacity: 1,
	scattering: 0.2,
	ground: 0.55,
	water: false
};

// the mist of the spray: the finest droplets, that hang in the air, white
const MIST = {
	count: 4096,
	drag: 2,
	rise: - 1.5,
	turbulence: 0.6,
	life: [ 1.6, 2.75 ],
	size: [ 0.3, 0.6 ],
	spread: 1.4,
	density: 0.45,
	fadeIn: 0.2, // of the life
	albedo: new THREE.Color( 0.97, 0.98, 1 ),
	scattering: 0.75,
	ground: 0.08,
	water: false
};

const DUST = {
	count: 12288,
	drag: 2.2,
	rise: 0, // the eddies carry it, up and down
	turbulence: 0.9,
	life: [ 5.9, 8.15 ],
	size: [ 0.4, 0.8 ],
	spread: 0.75, // m/s ^ 0.7
	density: 0.6, // each puff thick enough to be seen as one, fewer of them
	scale: 1.8, // of the size
	lifeOpacity: [ 0.05, 0.79, 0 ], // at the start, at the peak and at the end of the life
	fadeIn: 0.47, // of the life, as the puff swells and fills in
	fadeOut: 0.58, // of the life, where it starts to go
	fadeInCurve: 3.35, // above 1 the start is slower
	albedo: new THREE.Color( 0.78, 0.75, 0.69 ), // the fine coral sand, lighter in the air than on the ground
	scattering: 0.55,
	ground: 0.55, // the sand under it
	water: false
};

const _thrown = /*@__PURE__*/ new THREE.Vector3();

// the phase of Henyey-Greenstein, 1 when isotropic
const henyeyGreenstein = ( c, g ) => float( 1 - g * g ).div( pow( float( 1 + g * g ).sub( c.mul( 2 * g ) ), 1.5 ) );
const phaseOf = ( kind ) => ( c ) => mix( float( 1 ), henyeyGreenstein( c, kind.scattering ), 0.65 );

/**
 * Particles of water and sand thrown up by the car: the splash when it hits the sea and the spray of its
 * wheels and bow in the water, and the dust its wheels raise from dry sand. They live on the GPU: each
 * emission is a compute pass that writes a burst into a ring of particles, another moves them all every
 * frame, in the eddies of a field of noise.
 *
 * The water is droplets of their size, sheets of them drawn as a map of droplets, and mist. The dust and the
 * mist are puffs with a volume, marched through, their density a noise of smoke: turbulent fBm whose domain is
 * warped by more of it ( Quilez ), in swirls and wisps, that drifts as the puff ages; they shadow themselves, and each other through a grid
 * of their density about the car that the light of the sun and of the sky is marched through each frame ( an
 * opacity grid, as for the volumetric particles of games ). They scatter the sun forward and take the light of
 * the sky, of the ground and of the lamps of the car.
 */
export class Spray {

	/**
	 * @param {Renderer} renderer
	 * @param {Object} light - { sunColor: Node<vec3>, sunDirection: Node<vec3>, skyIrradiance: Node<vec3>,
	 * shadow: function( Node<vec3> ): Node<float>, lamps: function( position, toEye, phase ): Node<vec3>, optional }
	 * @param {Object} [options] - { puffs: 'soft' ( soft balls of smoke, frayed at the edge ) or 'billows' }
	 */
	constructor( renderer, light, options = {} ) {

		this.renderer = renderer;
		this.object = new THREE.Group();
		this.object.name = 'Spray';

		/** How much water and dust: multiplies the emission. */
		this.amount = { water: 1, dust: 0.45, sand: 2.9 };

		/** 0..1: how much the puffs shadow each other. */
		this.shadowing = uniform( 1 );

		/** 0..1: how much of the smoke the light goes through, from the sun, the sky and the ground, inside a puff and through the others: less lets more light in. */
		this.lightDepth = uniform( 0.6 );

		/** 0..1: how softly a puff goes to nothing toward its edge, its smoke thinning out, rather than ending at an outline. */
		this.softness = uniform( options.puffs === 'billows' ? 0 : 1 );

		/** 0..1: how much of its smoke the eye sees through a puff: less, the puffs are thinner, what is behind them shows more. */
		this.viewDepth = uniform( 0.75 );

		// the puffs of dust and mist are many and large, over each other: they are drawn in a scene of their own,
		// at a part of the resolution ( `particleScene`, see `composite()` ), against the depth of the scene drawn
		// before them, that has to be given as `sceneDepth.value`
		this.particleScene = new THREE.Scene();
		this.sceneDepth = texture( new THREE.DepthTexture( 1, 1 ) );

		// the grid
		this.gridOrigin = uniform( new THREE.Vector3() );
		this.gridDensity = instancedArray( CELLS, 'uint' ).toAtomic();
		this.gridTexture = new THREE.Storage3DTexture( GRID[ 0 ], GRID[ 1 ], GRID[ 2 ] );
		this.gridTexture.type = THREE.UnsignedByteType;
		this.gridTexture.format = THREE.RGBAFormat;
		this.gridTexture.magFilter = this.gridTexture.minFilter = THREE.LinearFilter;
		this.gridTexture.wrapS = this.gridTexture.wrapT = this.gridTexture.wrapR = THREE.ClampToEdgeWrapping;
		this.gridTexture.generateMipmaps = false;
		this.gridTexture.name = 'Spray.grid';

		this._clear = Fn( () => {

			atomicStore( this.gridDensity.element( instanceIndex ), uint( 0 ) );

		} )().compute( CELLS, [ 64 ] ).setName( 'Spray grid clear' );

		this._light = this._createLight( light );

		const grid = {
			origin: this.gridOrigin,
			density: this.gridDensity,
			light: texture3D( this.gridTexture ),
			shadowing: this.shadowing,
			lightDepth: this.lightDepth,
			viewDepth: this.viewDepth,
			softness: this.softness,
			depth: this.sceneDepth
		};

		// the maps of a puff of smoke, four of them
		this.puffTexture = createPuffs( options.puffs || 'soft' );
		const puffNode = texture( this.puffTexture );

		this.droplets = new ParticleSystem( DROPLETS, light, 'droplets' );
		this.sheets = new ParticleSystem( SHEETS, light, 'sheets' );
		this.mist = new ParticleSystem( MIST, light, 'volume', grid, puffNode );
		this.grains = new ParticleSystem( GRAINS, light, 'droplets' );
		this.sandSheets = new ParticleSystem( SAND_SHEETS, light, 'sheets' );
		this.dust = new ParticleSystem( DUST, light, 'volume', grid, puffNode );

		this.object.add( this.droplets.sprite, this.sheets.sprite, this.grains.sprite, this.sandSheets.sprite );
		this.particleScene.add( this.mist.sprite, this.dust.sprite );

		this._sheetsPending = 0;
		this._mistPending = 0;

	}

	// the light of the sun and of the sky that gets through the grid to each cell: r = sun, g = sky
	_createLight( light ) {

		const density = this.gridDensity;
		const origin = this.gridOrigin;

		const read = ( p ) => {

			const c = ivec3( floor( p.sub( origin ).div( CELL ) ) ).toVar();
			const inside = c.x.greaterThanEqual( 0 ).and( c.y.greaterThanEqual( 0 ) ).and( c.z.greaterThanEqual( 0 ) ).and( c.x.lessThan( GRID[ 0 ] ) ).and( c.y.lessThan( GRID[ 1 ] ) ).and( c.z.lessThan( GRID[ 2 ] ) );
			const index = uint( c.z.mul( GRID[ 0 ] * GRID[ 1 ] ).add( c.y.mul( GRID[ 0 ] ) ).add( c.x ).max( 0 ) ).min( CELLS - 1 );
			return inside.select( float( atomicLoad( density.element( index ) ) ).div( FIXED ), float( 0 ) );

		};

		return Fn( () => {

			const x = instanceIndex.mod( GRID[ 0 ] ), y = instanceIndex.div( GRID[ 0 ] ).mod( GRID[ 1 ] ), z = instanceIndex.div( GRID[ 0 ] * GRID[ 1 ] );
			const p = origin.add( vec3( x, y, z ).toFloat().add( 0.5 ).mul( CELL ) ).toVar();

			const sun = float( 0 ).toVar();
			for ( let i = 1; i <= SHADOW_STEPS; i ++ ) sun.addAssign( read( p.add( light.sunDirection.mul( ( i - 0.5 ) * CELL ) ) ) );

			const sky = float( 0 ).toVar();
			for ( let i = 1; i <= SKY_STEPS; i ++ ) sky.addAssign( read( p.add( vec3( 0, ( i - 0.5 ) * CELL, 0 ) ) ) );

			textureStore( this.gridTexture, uvec3( x, y, z ), vec4( exp( sun.mul( this.lightDepth ).mul( - CELL ) ), exp( sky.mul( this.lightDepth ).mul( - CELL * 0.5 ) ), 0, 1 ) );

		} )().compute( CELLS, [ 64 ] ).setName( 'Spray grid light' );

	}

	/**
	 * Throws water: droplets, sheets of them and mist.
	 *
	 * @param {Vector3} position - where, m
	 * @param {number} radius - over a disc this wide, m
	 * @param {Vector3} velocity - mean velocity, m/s
	 * @param {number} spread - random velocity, m/s
	 * @param {number} count - of droplets
	 */
	splash( position, radius, velocity, spread, count ) {

		count *= this.amount.water;

		this.droplets.emit( this.renderer, position, radius, velocity, spread, count );

		this._sheetsPending += count * 0.2;
		this.sheets.emit( this.renderer, position, radius, velocity, spread * 0.8, this._sheetsPending );
		this._sheetsPending %= 1;

		this._mistPending += count * 0.03;
		this.mist.emit( this.renderer, position, radius, velocity.clone().multiplyScalar( 0.6 ), spread * 0.5, this._mistPending );
		this._mistPending %= 1;

	}

	/**
	 * Raises dust, and throws grains of sand, see `splash()`.
	 *
	 * @param {Vector3} [trail] - the way the emitter came this frame, to spread the puffs along
	 */
	raise( position, radius, velocity, spread, count, trail = null ) {

		this.dust.emit( this.renderer, position, radius, velocity, spread, count * 3 * this.amount.dust, trail );

		const thrown = _thrown.copy( velocity ).multiplyScalar( 2 ).setY( velocity.y * 2 + 1.2 );
		this.grains.emit( this.renderer, position, radius, thrown, spread * 1.5 + 0.5, count * 5 * this.amount.sand, trail );

		this._sandPending = ( this._sandPending || 0 ) + count * 0.5 * this.amount.sand;
		this.sandSheets.emit( this.renderer, position, radius, thrown, spread + 0.3, this._sandPending, trail );
		this._sandPending %= 1;

	}

	/**
	 * @param {number} delta - s
	 * @param {Vector3} center - of the grid: the car
	 */
	/**
	 * The puffs drawn at a part of the resolution over the scene: each pixel takes the four texels of the puffs
	 * about it, weighted as bilinear and by how near the depth of the scene at each is to its own, so the puffs
	 * keep to the edges of what is in front of them.
	 *
	 * @param {Node<vec4>} colorNode - the scene
	 * @param {TextureNode} particlesNode - the puffs, premultiplied, with their coverage in alpha
	 * @param {TextureNode} depthNode - the depth of the scene, at the full resolution
	 * @param {number} scale - of the resolution of the puffs
	 * @return {Node<vec4>}
	 */
	composite( colorNode, particlesNode, depthNode, scale ) {

		return Fn( () => {

			const color = colorNode.toVar(); // first, that the scene is drawn before the puffs that read its depth

			const low = screenSize.mul( scale ).floor().toVar();
			const g = screenUV.mul( low ).sub( 0.5 ).toVar();
			const base = floor( g ).toVar();
			const f = g.sub( base ).toVar();

			const z = linearDepth( depthNode.sample( screenUV ).x ).toVar();
			const sum = vec4( 0 ).toVar();
			const total = float( 0 ).toVar();

			for ( const [ x, y ] of [[ 0, 0 ], [ 1, 0 ], [ 0, 1 ], [ 1, 1 ]] ) {

				const at = base.add( vec2( x + 0.5, y + 0.5 ) ).div( low ).toVar();
				const bilinear = ( x ? f.x : f.x.oneMinus() ).mul( y ? f.y : f.y.oneMinus() );
				const zt = linearDepth( depthNode.sample( at ).x );
				const w = bilinear.mul( exp( zt.sub( z ).abs().div( z.mul( 0.02 ).add( 1e-4 ) ).negate() ).add( 1e-3 ) );
				sum.addAssign( particlesNode.sample( at ).mul( w ) );
				total.addAssign( w );

			}

			const puffs = sum.div( total ).toVar();

			return vec4( color.rgb.mul( puffs.a.oneMinus() ).add( puffs.rgb ), color.a );

		} )();

	}

	update( delta, center ) {

		const renderer = this.renderer;

		this.gridOrigin.value.set(
			Math.floor( center.x / CELL - GRID[ 0 ] / 2 ) * CELL,
			Math.floor( center.y / CELL - 4 ) * CELL,
			Math.floor( center.z / CELL - GRID[ 2 ] / 2 ) * CELL
		);

		this.droplets.update( renderer, delta );
		this.sheets.update( renderer, delta );
		this.mist.update( renderer, delta );
		this.dust.update( renderer, delta );
		this.grains.update( renderer, delta );
		this.sandSheets.update( renderer, delta );

		renderer.compute( this._clear );
		this.mist.splat( renderer );
		this.dust.splat( renderer );
		renderer.compute( this._light );

	}

}

class ParticleSystem {

	constructor( kind, light, type, grid = null, puffs = null ) {

		this.kind = kind;
		this.count = kind.count;
		this.grid = grid;
		this._next = 0;
		this._seed = 0;

		// xyz, age; xyz velocity, life
		this.positions = instancedArray( kind.count, 'vec4' );
		this.velocities = instancedArray( kind.count, 'vec4' );

		// born dead
		const dead = this.velocities.value.array;
		for ( let i = 0; i < kind.count; i ++ ) dead[ i * 4 + 3 ] = - 1;

		this.delta = uniform( 0 );

		// what can be tuned
		this.rise = uniform( kind.rise );
		this.turbulence = uniform( kind.turbulence );
		this.scale = uniform( kind.scale || 1 ); // of the size
		this.density = uniform( kind.density || 1 );
		this.spread = uniform( kind.spread || 0 );

		// the life of a particle, and its opacity over it: from the start, it comes in to its peak by `fadeIn` of its
		// life ( slower at first with a curve above 1 ), holds it, and from `fadeOut` of its life goes to the end
		this.life = uniform( new THREE.Vector2( kind.life[ 0 ], kind.life[ 1 ] ) ); // s, the shortest and the longest
		const opacity = kind.lifeOpacity || [ 0, 1, 0 ];
		this.opacityStart = uniform( opacity[ 0 ] );
		this.opacityPeak = uniform( opacity[ 1 ] );
		this.opacityEnd = uniform( opacity[ 2 ] );
		this.fadeIn = uniform( kind.fadeIn || 0.05 );
		this.fadeOut = uniform( kind.fadeOut || 0.55 );
		this.fadeInCurve = uniform( kind.fadeInCurve || 1 );

		// one emission
		this.origin = uniform( new THREE.Vector4() ); // xyz, radius
		this.velocity = uniform( new THREE.Vector4() ); // xyz, spread
		this.burst = uniform( new THREE.Vector3() ); // count, first index, seed
		this.trail = uniform( new THREE.Vector3() ); // the way the emitter came this frame: spread along it

		this._emit = this._createEmit();
		this._move = this._createMove();

		// the size and the optical depth of a particle, for the material and for the grid
		const p = this.positions.element( instanceIndex );
		const birth = mix( kind.size[ 0 ], kind.size[ 1 ], hash( instanceIndex.add( 37 ) ) ).mul( this.scale );
		const age = p.w;
		const life = this.velocities.element( instanceIndex ).w;
		const t = age.div( life.max( 1e-3 ) ); // 0..1 over the life
		const fadeIn = this.fadeIn.max( 1e-3 );

		if ( type === 'volume' ) {

			// a puff starts small and swells smoothly as it comes in, then spreads more slowly as it slows down
			const swell = exp( t.div( fadeIn ).mul( - 2.5 ) ).oneMinus();
			this._size = birth.mul( mix( 0.7, 1, swell ) ).add( this.spread.mul( pow( age, 0.7 ) ).mul( swell ) );
			// as it spreads past its size at birth it thins out ( a cloud of the same dust would go as 1 / size², but it
			// takes in air that carries more of it ); while it swells, the dust comes into it
			this._sigma = this.density.mul( pow( birth.div( max( this._size, birth ) ), 1.5 ) ).div( 2 * 0.45 ); // per radius, at a density of 1 ( about 0.45 on average )

		} else {

			this._size = birth.add( age.mul( kind.growth || 0 ) );

		}

		// it comes in slowly, and goes as slowly
		this._emerge = smoothstep( 0, fadeIn, t );
		const going = smoothstep( max( this.fadeOut.min( 0.99 ), fadeIn ), 1, t );
		this._fade = mix( mix( this.opacityStart, this.opacityPeak, pow( this._emerge, this.fadeInCurve ) ), this.opacityEnd, going );

		if ( grid !== null ) this._splat = this._createSplat();

		const material = this._createMaterial( light, type, puffs );

		this.sprite = new THREE.Sprite( material );
		this.sprite.count = kind.count;
		this.sprite.frustumCulled = false;
		this.sprite.renderOrder = 10; // after the sea, that is drawn over what is behind it

	}

	_createEmit() {

		const { kind, positions, velocities, origin, velocity, burst, trail } = this;

		return Fn( () => {

			If( float( instanceIndex ).lessThan( burst.x ), () => {

				const index = instanceIndex.add( burst.y.toUint() ).mod( kind.count );
				const seed = instanceIndex.mul( 7 ).add( burst.z.toUint() );
				const r = ( k ) => hash( seed.add( k ) );

				// a point of the disc, and a random direction
				const angle = r( 1 ).mul( PI.mul( 2 ) );
				const radius = sqrt( r( 2 ) ).mul( origin.w );
				const at = origin.xyz.add( vec3( angle.cos().mul( radius ), r( 3 ).sub( 0.5 ).mul( 0.1 ), angle.sin().mul( radius ) ) ).add( trail.mul( r( 9 ) ) );

				const direction = normalize( vec3( r( 4 ).sub( 0.5 ), r( 5 ).sub( 0.5 ), r( 6 ).sub( 0.5 ) ).add( 1e-4 ) );
				const v = velocity.xyz.add( direction.mul( velocity.w.mul( r( 7 ) ) ) );

				const life = mix( this.life.x, this.life.y, r( 8 ) );

				positions.element( index ).assign( vec4( at, 0 ) );
				velocities.element( index ).assign( vec4( v, life ) );

			} );

		} )().compute( MAX_BURST, [ 64 ] );

	}

	_createMove() {

		const { kind, positions, velocities, delta } = this;

		return Fn( () => {

			const p = positions.element( instanceIndex ).toVar();
			const v = velocities.element( instanceIndex ).toVar();

			If( p.w.lessThan( v.w ), () => {

				const velocity = v.xyz.toVar();
				velocity.y.addAssign( this.rise.mul( delta ) );

				// the eddies of the air: a field of noise that drifts, that the drag pulls the particle toward
				if ( kind.turbulence > 0 ) {

					const eddies = mx_noise_vec3( p.xyz.mul( 0.45 ).add( vec3( 0, time.mul( - 0.4 ), time.mul( 0.13 ) ) ) );
					velocity.addAssign( eddies.mul( this.turbulence.mul( kind.drag ).mul( delta ) ) );

				}

				velocity.mulAssign( exp( delta.mul( - kind.drag ) ) );

				const position = p.xyz.add( velocity.mul( delta ) ).toVar();
				const age = p.w.add( delta ).toVar();

				// water falling back into the sea is gone
				if ( kind.water ) {

					If( position.y.lessThan( 0.02 ).and( velocity.y.lessThan( 0 ) ), () => {

						age.assign( v.w );

					} );

				}

				positions.element( instanceIndex ).assign( vec4( position, age ) );
				velocities.element( instanceIndex ).assign( vec4( velocity, v.w ) );

			} );

		} )().compute( kind.count, [ 64 ] );

	}

	// adds the puffs to the grid: its extinction over its volume, at 8 points of it, each spread over the 8
	// cells about it
	_createSplat() {

		const { positions, velocities, grid } = this;

		return Fn( () => {

			const p = positions.element( instanceIndex );

			If( p.w.lessThan( velocities.element( instanceIndex ).w ), () => {

				const radius = this._size.mul( 0.5 ).toVar();
				// extinction × volume, of an eighth of the puff, per cell volume: the extinction it adds to a cell
				const share = this._sigma.div( radius ).mul( 0.45 ).mul( radius.mul( radius ).mul( radius ).mul( 4 / 3 * Math.PI ) ).mul( this._fade ).div( 8 * CELL * CELL * CELL ).toVar();

				for ( const corner of [[ - 1, - 1, - 1 ], [ 1, - 1, - 1 ], [ - 1, 1, - 1 ], [ 1, 1, - 1 ], [ - 1, - 1, 1 ], [ 1, - 1, 1 ], [ - 1, 1, 1 ], [ 1, 1, 1 ]] ) {

					const g = p.xyz.add( vec3( ...corner ).mul( radius.mul( 0.45 ) ) ).sub( grid.origin ).div( CELL ).sub( 0.5 ).toVar();
					const base = floor( g ).toVar();
					const f = g.sub( base ).toVar();

					for ( let i = 0; i < 8; i ++ ) {

						const o = [ i & 1, ( i >> 1 ) & 1, ( i >> 2 ) & 1 ];
						const c = ivec3( base.add( vec3( ...o ) ) ).toVar();
						const w = ( o[ 0 ] ? f.x : f.x.oneMinus() ).mul( o[ 1 ] ? f.y : f.y.oneMinus() ).mul( o[ 2 ] ? f.z : f.z.oneMinus() );

						If( c.x.greaterThanEqual( 0 ).and( c.y.greaterThanEqual( 0 ) ).and( c.z.greaterThanEqual( 0 ) ).and( c.x.lessThan( GRID[ 0 ] ) ).and( c.y.lessThan( GRID[ 1 ] ) ).and( c.z.lessThan( GRID[ 2 ] ) ), () => {

							const index = uint( c.z.mul( GRID[ 0 ] * GRID[ 1 ] ).add( c.y.mul( GRID[ 0 ] ) ).add( c.x ) );
							atomicAdd( grid.density.element( index ), uint( share.mul( w ).mul( FIXED ) ) );

						} );

					}

				}

			} );

		} )().compute( this.kind.count, [ 64 ] );

	}

	_createMaterial( light, type, puffs ) {

		const { kind, positions, velocities } = this;

		const material = new THREE.SpriteNodeMaterial();
		material.transparent = true;
		material.depthWrite = false;

		const p = positions.element( instanceIndex );
		const velocity = velocities.element( instanceIndex ).xyz;
		const age = p.w;
		const alive = age.lessThan( velocities.element( instanceIndex ).w );
		const size = this._size.toVar();
		const fade = this._fade;

		material.positionNode = p.xyz;

		// the light about a particle, the same for all of it: worked out at its vertices, not at each of its pixels
		// ( positionWorld is its centre )
		const V = normalize( cameraPosition.sub( positionWorld ) );
		const L = light.sunDirection;
		const phase = phaseOf( kind );
		const sunLight = light.sunColor.mul( light.shadow( positionWorld ) );
		const sunE = varying( sunLight );
		const skyE = light.skyIrradiance;
		const groundE = varying( sunLight.mul( max( L.y, 0 ) ).add( skyE ).mul( kind.ground ) ); // up from the ground
		const lampE = light.lamps ? varying( light.lamps( positionWorld, V, phase ) ) : vec3( 0 );
		const sunPhase = varying( phase( dot( V.negate(), L ) ) );
		const albedo = vec3( kind.albedo.r, kind.albedo.g, kind.albedo.b );

		// soft particles: they fade where they near what is behind them, over a part of their size
		const depth = type === 'volume' ? this.grid.depth.sample( screenUV ).x : viewportDepthTexture();
		const sceneZ = linearDepth( depth ).mul( cameraFar.sub( cameraNear ) ).add( cameraNear );
		const soft = ( depth ) => clamp( sceneZ.sub( positionView.z.negate() ).div( depth ), 0, 1 );

		if ( type === 'volume' ) {

			const grid = this.grid;

			// a puff turns slowly as it billows out
			const rotation = hash( instanceIndex.add( 5 ) ).mul( PI.mul( 2 ) ).add( age.mul( hash( instanceIndex.add( 6 ) ).sub( 0.5 ).mul( 0.6 ) ) ).toVar();
			material.rotationNode = rotation;
			material.scaleNode = alive.select( vec2( size ), vec2( 0 ) );

			// the light that gets to it through the other puffs, from the grid: beyond its own edge, toward the light
			const cell = ( at ) => at.sub( grid.origin ).div( vec3( GRID[ 0 ] * CELL, GRID[ 1 ] * CELL, GRID[ 2 ] * CELL ) );
			const others = varying( mix( vec2( 1 ), vec2(
				grid.light.sample( cell( positionWorld.add( L.mul( size.mul( 0.5 ) ) ) ) ).level( 0 ).r,
				grid.light.sample( cell( positionWorld.add( vec3( 0, size.mul( 0.5 ), 0 ) ) ) ).level( 0 ).g
			), grid.shadowing ) );

			// directions in the frame of the sprite: x, y along it, z toward the eye
			const c = cos( rotation ), s = sin( rotation );
			const toFrame = ( d ) => {

				const v = cameraViewMatrix.mul( vec4( d, 0 ) ).xyz;
				return vec3( dot( v.xy, vec2( c, s ) ), dot( v.xy, vec2( s.negate(), c ) ), v.z );

			};

			const sunInFrame = varying( toFrame( L ) );
			const upInFrame = varying( toFrame( vec3( 0, 1, 0 ) ) );

			// the puff is a map of smoke ( one of four ): billows inside a ragged outline, with the finer detail of
			// smoke over them, its value the thickness of the smoke along the view. A young puff is only its thickest
			// billows, and fills in ( it dissolves in, rather than fading ); as it ages it thins out into wisps again
			const tAge = age.div( velocities.element( instanceIndex ).w );
			const thresholdV = varying( tAge.mul( 0.2 ).add( 0.02 ).add( this._emerge.oneMinus().mul( 0.3 ) ) );
			const tileV = varying( vec2( hash( instanceIndex.add( 71 ) ).mul( 2 ).floor(), hash( instanceIndex.add( 72 ) ).mul( 2 ).floor() ).mul( 0.5 ) );
			const sigmaV = varying( this._sigma );
			const radiusV = varying( size.mul( 0.5 ) );
			const fadeV = varying( fade );

			// a puff of dust or mist: the map gives the smoke along the ray through it, its optical depth is had in
			// closed form ( the smoke falls off as a gaussian in depth ), and it is lit once, at a point a little in
			// front of its middle. The light of the sun goes through the rest of the sphere, the sky's from above,
			// the ground's from below
			material.colorNode = Fn( () => {

				const q = uv().sub( 0.5 ).mul( 2 ).toVar(); // the sprite, -1..1, in units of the radius
				const half = sqrt( max( dot( q, q ).oneMinus(), 0 ) ).toVar(); // half the chord of the ray

				const sun = sunInFrame, up = upInFrame, threshold = thresholdV, sigma = sigmaV;

				const mapAt = ( v ) => puffs.sample( tileV.add( clamp( v.mul( 0.5 ).add( 0.5 ), 0.004, 0.996 ).mul( 0.5 ) ) ).level( 0 ).r;
				// how much of the puff is there for a thickness of the map: past a threshold that rises with its age
				// ( an outline ), or as much as the map ( the smoke thinning out to the edge ), thinned by the threshold
				const coverage = ( h ) => mix(
					smoothstep( threshold, threshold.add( 0.35 ), h ).mul( h.mul( 0.6 ).add( 0.4 ) ),
					h.sub( threshold.mul( 0.5 ) ).max( 0 ).div( threshold.mul( 0.5 ).oneMinus() ),
					grid.softness
				);

				const thickness = mapAt( q ).toVar();
				const here = coverage( thickness ).toVar();

				// nothing of the puff here ( its corners, its gaps ): nothing to blend
				If( here.lessThan( 1e-3 ), () => {

					Discard();

				} );

				// the smoke along the ray: a gaussian in depth as wide as the map is thick, cut by the sphere
				const width = thickness.mul( 0.75 ).add( 0.25 ).toVar();
				const x = half.div( width ).mul( Math.SQRT2 );
				const erf = sqrt( exp( x.mul( x ).mul( - 4 / Math.PI ) ).oneMinus() );
				const column = here.mul( 2.8 ).mul( width ).mul( Math.sqrt( Math.PI / 2 ) ).mul( erf );

				// soft particles, in the volume: what of the puff lies behind the ground is not there, so it sits on it
				const behind = sceneZ.sub( positionView.z.negate() ).div( radiusV ).toVar(); // in radii
				const ground = smoothstep( width.mul( - 0.5 ), width.mul( 0.5 ), behind );

				const opacity = exp( sigma.mul( grid.viewDepth ).mul( column ).mul( ground ).negate() ).oneMinus().toVar();

				// lit at a point a little in front of the middle, where most of what is seen of it is
				const at = vec3( q, half.mul( 0.3 ) ).toVar();
				const r2 = dot( at, at ).toVar();

				// the way out of the sphere toward a direction
				const out = ( d ) => {

					const b = dot( at, d );
					return b.negate().add( sqrt( max( b.mul( b ).sub( r2.sub( 1 ) ), 0 ) ) );

				};

				// the normal of the smoke, as a normal map gives a sprite: the map a little toward the sun. Where the
				// smoke grows toward the light this point is in its shade, where it falls the point faces the light
				const there = coverage( mapAt( q.add( sun.xy.mul( 0.12 ) ) ) );
				const facing = clamp( there.sub( here ).mul( - 1.7 ).add( 1 ), 0.3, 1.7 );

				// and the normal of the sphere for the light all around: the sky on its top, the sand under it
				const normalUp = dot( at.div( sqrt( r2 ).max( 1e-3 ) ), up ).mul( 0.35 );

				// to the sun: the light that comes straight through, and the light scattered on in the puff that
				// gets further ( a cheap multiple scattering )
				const lightSigma = sigma.mul( grid.lightDepth );
				const toSun = lightSigma.mul( 0.35 ).mul( out( sun ) );
				const direct = mix( exp( toSun.negate() ), exp( toSun.mul( - 0.2 ) ), 0.5 ).mul( others.x ).mul( facing );
				const above = exp( lightSigma.mul( 0.25 ).mul( out( up ) ).negate() ).mul( others.y ).mul( normalUp.add( 0.65 ) );
				const below = exp( lightSigma.mul( 0.25 ).mul( out( up.negate() ) ).negate() ).mul( normalUp.negate().add( 0.65 ) );

				const lit = sunE.mul( direct.mul( sunPhase ) ).add( skyE.mul( above ) ).add( groundE.mul( below ) ).add( lampE.mul( above.add( below ).mul( 0.5 ) ) );

				return vec4( lit.mul( albedo ).div( PI ), opacity.mul( fadeV ).mul( soft( 0.05 ) ) );

			} )();

		} else {

			// on screen, a streak along the motion over the shutter time
			const motion = cameraViewMatrix.mul( vec4( velocity, 0 ) ).xy.mul( SHUTTER ).toVar();
			material.rotationNode = atan( motion.y, motion.x );

			// a droplet too small for a pixel is drawn as large as a pixel and a half, as much fainter
			const depth = cameraViewMatrix.mul( vec4( p.xyz, 1 ) ).z.negate().max( 0.05 );
			const pixels = screenSize.y.mul( 0.5 ).mul( cameraProjectionMatrix.element( 1 ).y ).div( depth ); // per metre
			const drawn = type === 'droplets' ? max( size, float( MIN_PIXELS ).div( pixels ) ).toVar() : size;
			const coverage = type === 'droplets' ? pow( size.div( drawn ), 2 ) : float( 1 );

			const stretch = length( motion ).div( drawn ).add( 1 ).toVar();
			material.scaleNode = alive.select( vec2( drawn.mul( stretch ), drawn ), vec2( 0 ) );

			// a droplet lights up against the sun, and takes the sky, the sea under it and the lamps
			const radiance = albedo.mul( sunE.mul( sunPhase ).add( skyE ).add( groundE ).add( lampE ) ).div( Math.PI );

			const r = uv().sub( 0.5 ).mul( 2 ).toVar();
			let shape;

			if ( type === 'droplets' ) {

				shape = exp( dot( r, r ).mul( - 2.5 ) ).mul( smoothstep( 1, 0.75, length( r ) ) );

			} else {

				// a map of droplets: cells, a droplet in some of them, more toward the middle of the sheet; each of its
				// size on screen, a pixel at least. Two maps over each other, that the cells do not show.
				shape = Fn( () => {

					const cover = float( 0 ).toVar();
					const envelope = ( at ) => exp( dot( at, at ).mul( - 2.2 ) ).mul( smoothstep( 1, 0.6, length( at ) ) );

					for ( const [ cells, offset ] of [[ 9, 0 ], [ 14, 0.37 ]] ) {

						const g = uv().add( offset ).mul( cells ).toVar();
						const cell = floor( g );
						const id = instanceIndex.mul( 4099 ).add( cell.x.toUint() ).add( cell.y.toUint().mul( 61 ) ).mul( 5 ).toVar();
						const centre = vec2( hash( id.add( 1 ) ), hash( id.add( 2 ) ) ).mul( 0.6 ).add( 0.2 );
						const middle = cell.add( 0.5 ).div( cells ).sub( offset ).sub( 0.5 ).mul( 2 );
						const present = step( hash( id ), envelope( middle ).mul( kind.cells ) );

						const radius = mix( kind.droplet[ 0 ], kind.droplet[ 1 ], pow( hash( id.add( 3 ) ), 2 ) ).mul( this.scale ).div( size ).mul( cells ).toVar(); // in cells
						const pixel = length( fwidth( g ) ).mul( 0.7 ).toVar();
						const shown = max( radius, pixel.mul( 0.6 ) );
						const d = length( fract( g ).sub( centre ) );

						const drop = smoothstep( shown, shown.sub( pixel ), d ).mul( pow( radius.div( shown ), 2 ) ).mul( present ).mul( hash( id.add( 4 ) ).mul( 0.5 ).add( 0.5 ) );
						cover.assign( max( cover, drop ) );

					}

					return cover;

				} )();

			}

			material.colorNode = vec4( radiance, clamp( shape.mul( fade ).mul( soft( 0.05 ) ).mul( kind.opacity ).mul( coverage ).div( stretch ), 0, 1 ) );

		}

		// nothing to the other outputs of the pass ( normals, reflections ): blended at no opacity
		material.mrtNode = mrt( { normal: vec4( 0 ), oceanReflection: vec4( 0 ), diffuseColor: vec4( 0 ) } );

		return material;

	}

	emit( renderer, position, radius, velocity, spread, count, trail = null ) {

		count = Math.min( Math.floor( count ), MAX_BURST );
		if ( count <= 0 ) return;

		if ( trail !== null ) this.trail.value.copy( trail ); else this.trail.value.set( 0, 0, 0 );

		this.origin.value.set( position.x, position.y, position.z, radius );
		this.velocity.value.set( velocity.x, velocity.y, velocity.z, spread );
		this.burst.value.set( count, this._next, this._seed );

		renderer.compute( this._emit );

		this._next = ( this._next + count ) % this.count;
		this._seed = ( this._seed + 7919 * count ) % 1000003;

	}

	update( renderer, delta ) {

		this.delta.value = Math.min( delta, 0.05 );
		renderer.compute( this._move );

	}

	splat( renderer ) {

		renderer.compute( this._splat );

	}

}

/**
 * The maps of a puff of smoke, four in a texture of 2 × 2, made once. Soft: a ball of smoke, thick and smooth in
 * the middle, that thins out to nothing toward a lumpy edge where the cloudy detail of fBm frays it. Billows: soft
 * balls of smoke of a few sizes heaped about the middle, whose outline is ragged by a warp, the cloudy detail over
 * them. The value is the thickness of the smoke along the view, 0 at the edge of each map.
 *
 * @param {string} style - 'soft' or 'billows'
 * @return {DataTexture}
 */
function createPuffs( style ) {

	const N = PUFF_SIZE;
	const data = new Uint8Array( 4 * N * N * 4 );

	let seed = 7;
	const random = () => ( seed = ( seed * 16807 ) % 2147483647 ) / 2147483647;

	// value noise, smooth
	const lattice = new Float32Array( 256 * 256 );

	for ( let i = 0; i < lattice.length; i ++ ) {

		let h = Math.imul( i ^ 0x9e3779b9, 0x85ebca6b );
		h = Math.imul( h ^ ( h >>> 13 ), 0xc2b2ae35 );
		lattice[ i ] = ( ( h ^ ( h >>> 16 ) ) >>> 0 ) / 4294967296;

	}

	const value = ( x, y ) => {

		const ix = Math.floor( x ), iy = Math.floor( y );
		const fx = x - ix, fy = y - iy;
		const ux = fx * fx * ( 3 - 2 * fx ), uy = fy * fy * ( 3 - 2 * fy );
		const at = ( i, j ) => lattice[ ( ( iy + j ) & 255 ) * 256 + ( ( ix + i ) & 255 ) ];
		const a = at( 0, 0 ) + ( at( 1, 0 ) - at( 0, 0 ) ) * ux;
		const b = at( 0, 1 ) + ( at( 1, 1 ) - at( 0, 1 ) ) * ux;
		return a + ( b - a ) * uy;

	};

	const fbm = ( x, y, octaves ) => {

		let sum = 0, amplitude = 0.5, total = 0;

		for ( let i = 0; i < octaves; i ++ ) {

			sum += value( x, y ) * amplitude;
			total += amplitude;
			x = x * 2.03 + 17.1; y = y * 2.03 - 9.7;
			amplitude *= 0.5;

		}

		return sum / total; // 0..1

	};

	const field = new Float32Array( N * N );

	for ( let tile = 0; tile < 4; tile ++ ) {

		// the billows: a few large ones in the middle, smaller ones toward the outside
		const billows = [];

		for ( let i = 0; i < 22; i ++ ) {

			const far = Math.sqrt( random() ) * 0.24;
			const angle = random() * Math.PI * 2;
			billows.push( { x: Math.cos( angle ) * far, y: Math.sin( angle ) * far, r: 0.1 + ( 0.24 - far ) * 0.5 * ( 0.6 + random() * 0.8 ) } );

		}

		const ox = random() * 200, oy = random() * 200;
		let peak = 0;

		for ( let j = 0; j < N; j ++ ) {

			for ( let i = 0; i < N; i ++ ) {

				let x = ( i + 0.5 ) / N - 0.5, y = ( j + 0.5 ) / N - 0.5;

				if ( style === 'soft' ) {

					// the edge lumpy: the distance from the middle stretched and shrunk by a broad noise
					const r = Math.sqrt( x * x + y * y );
					const lumps = fbm( x * 3 + ox, y * 3 + oy, 4 );
					const core = Math.min( Math.max( 1 - r * ( 0.75 + 0.6 * lumps ) / 0.4, 0 ), 1 );
					const ball = core * core * ( 3 - 2 * core );

					// the cloudy detail: faint in the thick of it, all there is of it toward the edge, where it frays
					const detail = fbm( x * 8 + ox, y * 8 + oy, 6 );
					const frayed = Math.min( Math.max( ( detail - 0.32 ) / 0.4, 0 ), 1 );
					const v = Math.pow( ball, 0.55 ) * ( frayed + ( 0.85 + 0.3 * detail - frayed ) * ball );

					const edge = Math.min( Math.max( ( 0.49 - r ) / 0.06, 0 ), 1 );
					field[ j * N + i ] = v * edge;
					peak = 1.05; // not the brightest texel: the thick of it all but full
					continue;

				}

				// a warp, that the billows are not round
				x += ( fbm( x * 5 + ox, y * 5 + oy, 3 ) - 0.5 ) * 0.12;
				y += ( fbm( x * 5 + oy + 31, y * 5 + ox, 3 ) - 0.5 ) * 0.12;

				let sum = 0;

				for ( const b of billows ) {

					const dx = x - b.x, dy = y - b.y;
					const d2 = ( dx * dx + dy * dy ) / ( b.r * b.r );
					if ( d2 < 1 ) sum += Math.pow( 1 - d2, 0.8 ) * b.r * 6; // the thickness of a ball of smoke

				}

				const heap = 1 - Math.exp( - sum * 0.5 );

				// the cloudy detail of smoke over the billows, darker in its folds
				const detail = fbm( x * 9 + ox, y * 9 + oy, 5 );

				// to nothing at the edge of the map, whatever the warp
				const r = Math.sqrt( ( ( i + 0.5 ) / N - 0.5 ) ** 2 + ( ( j + 0.5 ) / N - 0.5 ) ** 2 );
				const edge = Math.min( Math.max( ( 0.49 - r ) / 0.12, 0 ), 1 );

				const v = heap * Math.pow( 0.5 + 0.7 * detail, 1.5 ) * edge * edge * ( 3 - 2 * edge );

				field[ j * N + i ] = v;
				peak = Math.max( peak, v );

			}

		}

		const tx = ( tile % 2 ) * N, ty = Math.floor( tile / 2 ) * N;

		for ( let j = 0; j < N; j ++ ) {

			for ( let i = 0; i < N; i ++ ) {

				const k = ( ( ty + j ) * 2 * N + tx + i ) * 4;
				data[ k ] = Math.round( Math.min( field[ j * N + i ] / peak, 1 ) * 255 );
				data[ k + 3 ] = 255;

			}

		}

	}

	const map = new THREE.DataTexture( data, 2 * N, 2 * N );
	map.magFilter = map.minFilter = THREE.LinearFilter;
	map.generateMipmaps = false;
	map.name = 'Spray.puffs';
	map.needsUpdate = true;

	return map;

}

/**
 * Emits a whole number of particles a frame from a rate, carrying the fraction over.
 *
 * @param {Object} state - holds the fraction, in `state.fraction`
 * @param {number} rate - particles a second
 * @param {number} delta - s
 * @return {number}
 */
export function emitted( state, rate, delta ) {

	const n = ( state.fraction || 0 ) + rate * delta;
	const whole = Math.floor( n );
	state.fraction = n - whole;
	return whole;

}
