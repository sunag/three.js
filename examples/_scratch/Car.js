// A car to drive around the island: a raycast vehicle ( a rigid body on four spring-damper
// wheels ) over the heightmap of the terrain, read back from the GPU.
// Dev only, not part of the example.

import * as THREE from 'three/webgpu';
import { Fn, atan, dot, exp, instanceIndex, instancedArray, luminance, materialAO, materialColor, max, mrt, positionWorld, select, smoothstep, sqrt, textureLoad, uniform, uv, uvec2, vec2, vec3, vec4 } from 'three/tsl';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { emitted } from './Spray.js';

const GRAVITY = 9.81;
const STEP = 1 / 240; // s, fixed physics step
const SEA_LEVEL = 0;

// the car: the model faces +z, +x is its left, y up; metres and kilograms
const MASS = 1500;
const SIZE = new THREE.Vector3( 1.9, 1.2, 4.6 ); // for the inertia of a box
const CENTER_OF_MASS = new THREE.Vector3( 0, 0.55, - 0.235 ); // in the model
const WHEEL_RADIUS = 0.435;
const WHEEL_Y = 0.47; // centre of the wheels in the model, at rest
const WHEELS = [
	{ x: 0.91, z: 1.30, front: true },
	{ x: - 0.91, z: 1.30, front: true },
	{ x: 0.91, z: - 1.77, front: false },
	{ x: - 0.91, z: - 1.77, front: false }
];

const SUSPENSION_TOP = 0.12; // mount above the wheel centre at rest
const SUSPENSION_LENGTH = 0.225; // free length: the static sag puts the wheel where the model has it
const SPRING = 35000; // N/m
const DAMPER = 4000; // N s/m
const BUMP_STOP = 200000; // N/m, past the travel

const ENGINE_FORCE = 12000; // N, all wheels
const ENGINE_POWER = 250000; // W
const BRAKE = 0.9; // of the grip
const ROLLING = 0.015;
const DRAG = 0.5 * 1.2 * 0.32 * 2.2; // ½ ρ Cd A
const MAX_STEER = 0.6; // rad

// the lamps, in the model
const HEADLAMP = new THREE.Vector3( 0, 0.74, 2.12 );
const TAILLAMP = new THREE.Vector3( 0, 1.1, - 2.1 );
const HEAD_LUMINANCE = 2e5; // cd/m², of the lens of an LED headlamp
const HEAD_INTENSITY = 40000; // cd, of a low beam, at its brightest
// the frustum of the low beams: 2 × 26° high, 2 × 49° wide
const BEAM_ANGLE = 0.45;
const BEAM_ASPECT = 2.4;
const DEG = 180 / Math.PI;

// The light of a low beam ( ECE R112 ), relative to its brightest, at the projected coordinate of the projector: a hot
// spot a little below the horizon and to the kerb side, a wide flat spread and a dim flood under it, and nothing above
// a sharp cutoff, level on the side of the traffic and rising 15° on the other. The lens of a projector separates the
// colours at the cutoff, blue above and amber below; and a little stray light, bluish, goes over it.
const lowBeam = Fn( ( [ coord ] ) => {

	const tanV = Math.tan( BEAM_ANGLE ), tanH = tanV * BEAM_ASPECT;
	const h = atan( coord.x.sub( 0.5 ).mul( 2 * tanH ) ).mul( DEG ).toVar(); // degrees, to the right of the car
	const v = atan( coord.y.sub( 0.5 ).mul( 2 * tanV ) ).mul( DEG ).toVar(); // degrees, up

	const cut = max( h, 0 ).mul( Math.tan( 15 / DEG ) ).min( 1.2 ).sub( 0.57 ).toVar(); // traffic on the right
	const edge = ( shift ) => smoothstep( cut.add( shift ).add( 0.15 ), cut.add( shift ).sub( 0.15 ), v );
	const under = vec3( edge( - 0.12 ), edge( 0 ), edge( 0.16 ) ).toVar();

	const g = ( x, s ) => exp( x.div( s ).mul( x.div( s ) ).negate() );
	const hot = g( h.sub( 2 ), 7 ).mul( g( v.add( 1.4 ), 1.8 ) );
	const wide = g( h, 28 ).mul( g( v.add( 2.5 ), 4 ) ).mul( 0.12 );
	const flood = g( h, 60 ).mul( g( v.add( 8 ), 9 ) ).mul( 0.012 );
	const stray = g( h, 14 ).mul( smoothstep( 10, 0, v ) ).mul( 0.006 );

	return under.mul( hot.mul( 0.8 ).add( wide ).add( flood ) ).add( vec3( 0.75, 0.88, 1.2 ).mul( stray ).mul( under.y.oneMinus() ) );

} );

// the glare of a headlamp in the lens that looks at it: a share of its light spread about it, in a sprite of a fixed
// angular size; its colours a little apart, red wider than blue
const LENS_AREA = 0.008; // m², of the lit lens of a headlamp
const GLARE_SHARE = 0.04;
const GLARE_SIZE = 0.5; // rad, across
const glareSpread = ( r, w ) => Math.exp( - ( ( r / ( 0.035 * w ) ) ** 2 ) ) + 0.12 * ( 1 + ( r / ( 0.05 * w ) ) ** 2 ) ** - 1.5;
const GLARE_NORM = ( () => { // ∫ spread 2π r dr, r in 0..1 ( the radius of the sprite )

	let sum = 0;
	for ( let i = 0; i < 2000; i ++ ) {

		const r = ( i + 0.5 ) / 2000; sum += glareSpread( r, 1 ) * 2 * Math.PI * r / 2000;

	}

	return sum;

} )();

const TAIL = { luminance: 3000, intensity: 3 }; // cd/m², cd ( ECE R7: 4 to 12 cd, most of it to the back )
const TAIL_BRAKE = { luminance: 2e4, intensity: 60 }; // the brake lamps ( 60 to 185 cd )

// the body against the ground, where the wheels are not enough ( a roll over )
const HULL = [];
for ( const x of [ - 0.95, 0.95 ] ) for ( const y of [ 0.3, 1.35 ] ) for ( const z of [ - 2.25, 2.25 ] ) HULL.push( new THREE.Vector3( x, y, z ).sub( CENTER_OF_MASS ) );

const _v1 = new THREE.Vector3(), _v2 = new THREE.Vector3(), _v3 = new THREE.Vector3(), _v4 = new THREE.Vector3();
const _q = new THREE.Quaternion();

/** The terrain on the CPU: the heightmap of the GPU, bilinear as the GPU samples it. */
class Heightfield {

	constructor( data, resolution, size, outside ) {

		this.data = data;
		this.resolution = resolution;
		this.size = size;
		this.outside = outside;

	}

	height( x, z ) {

		const N = this.resolution;
		const u = ( x / this.size + 0.5 ) * N - 0.5, v = ( z / this.size + 0.5 ) * N - 0.5;

		if ( u < 0 || v < 0 || u > N - 1 || v > N - 1 ) return this.outside;

		const i = Math.floor( u ), j = Math.floor( v );
		const fu = u - i, fv = v - j;
		const i1 = Math.min( i + 1, N - 1 ), j1 = Math.min( j + 1, N - 1 );
		const d = this.data;

		const a = d[ j * N + i ] * ( 1 - fu ) + d[ j * N + i1 ] * fu;
		const b = d[ j1 * N + i ] * ( 1 - fu ) + d[ j1 * N + i1 ] * fu;

		return a * ( 1 - fv ) + b * fv;

	}

	normal( x, z, target ) {

		const e = this.size / this.resolution;
		const dx = this.height( x + e, z ) - this.height( x - e, z );
		const dz = this.height( x, z + e ) - this.height( x, z - e );

		return target.set( - dx, 2 * e, - dz ).normalize();

	}

	static async fromTexture( renderer, texture, resolution, size, outside ) {

		const buffer = instancedArray( resolution * resolution, 'float' );

		const copy = Fn( () => {

			const x = instanceIndex.mod( resolution ), y = instanceIndex.div( resolution );
			buffer.element( instanceIndex ).assign( textureLoad( texture, uvec2( x, y ) ).r );

		} )().compute( resolution * resolution, [ 64 ] );

		renderer.compute( copy );

		const data = new Float32Array( await renderer.getArrayBufferAsync( buffer.value ) );

		return new Heightfield( data, resolution, size, outside );

	}

}

/**
 * A material of the car under the water: the light of the sky, diffuse and reflected, fades with the depth, and
 * what is left of it is the colour of the water, its red taken first ( the sun's light carries the caustics and
 * the absorption on its own, in its colour, OceanMesh.sunlightNode ).
 *
 * @param {NodeMaterial} material
 * @param {OceanMesh} ocean
 * @return {NodeMaterial}
 */
function underwater( material, ocean ) {

	const depth = ocean.seaLevel.sub( positionWorld.y ).max( 0 );
	const down = exp( ocean.absorption.add( ocean.scattering.mul( 0.5 ) ).mul( depth.mul( - 1.25 ) ) ); // diffuse, a mean cosine of 0.8
	const hue = down.div( luminance( down ).max( 1e-4 ) );

	material.aoNode = material.aoMap ? materialAO.mul( ocean.ambientNode( positionWorld ) ) : ocean.ambientNode( positionWorld );
	material.colorNode = materialColor.mul( vec4( hue, 1 ) );

	return material;

}

/**
 * The light of the lamps of the car where the scene does not take it from its lights: on the particles it throws
 * up ( Spray ), that scatter it. The low beams with their pattern, the red lamps at the back.
 */
export class CarLamps {

	constructor() {

		this.heads = [ uniform( new THREE.Vector3() ), uniform( new THREE.Vector3() ) ];
		this.tails = [ uniform( new THREE.Vector3() ), uniform( new THREE.Vector3() ) ];
		this.forward = uniform( new THREE.Vector3( 0, 0, 1 ) );
		this.right = uniform( new THREE.Vector3( - 1, 0, 0 ) ); // of the car
		this.up = uniform( new THREE.Vector3( 0, 1, 0 ) );
		this.head = uniform( 0 ); // the intensity of a low beam at its brightest, in the units of the scene
		this.tail = uniform( 0 );
		this.tailColor = new THREE.Color( 0xff0a14 );

	}

	/**
	 * The light of the lamps scattered toward the eye at a point, as an irradiance times a phase.
	 *
	 * @param {Node<vec3>} position - world
	 * @param {Node<vec3>} toEye - unit, from the point
	 * @param {function( Node<float> ): Node<float>} phase - of the cosine between the light's way and the way to the eye, 1 when isotropic
	 * @return {Node<vec3>}
	 */
	irradianceAt( position, toEye, phase ) {

		const tanV = Math.tan( BEAM_ANGLE ), tanH = tanV * BEAM_ASPECT;
		let sum = vec3( 0 );

		for ( const lamp of this.heads ) {

			const l = position.sub( lamp ).toVar();
			const d2 = dot( l, l ).max( 0.01 ).toVar();
			const z = dot( l, this.forward ).toVar();
			const coord = vec2( dot( l, this.right ).div( z.mul( 2 * tanH ) ), dot( l, this.up ).div( z.mul( 2 * tanV ) ) ).add( 0.5 ).toVar();
			const inside = z.greaterThan( 0.01 ).and( coord.x.greaterThan( 0 ) ).and( coord.x.lessThan( 1 ) ).and( coord.y.greaterThan( 0 ) ).and( coord.y.lessThan( 1 ) );
			const pattern = select( inside, lowBeam( coord ), vec3( 0 ) );
			sum = sum.add( pattern.mul( this.head ).div( d2 ).mul( phase( dot( l.div( sqrt( d2 ) ), toEye ) ) ) );

		}

		for ( const lamp of this.tails ) {

			const l = position.sub( lamp ).toVar();
			const d2 = dot( l, l ).max( 0.01 ).toVar();
			const way = l.div( sqrt( d2 ) ).toVar();
			const back = smoothstep( - 0.2, 0.4, dot( way, this.forward ).negate() );
			sum = sum.add( vec3( this.tailColor.r, this.tailColor.g, this.tailColor.b ).mul( this.tail.mul( back ) ).div( d2 ).mul( phase( dot( way, toEye ) ) ) );

		}

		return sum;

	}

}

export class Car {

	/**
	 * @param {Renderer} renderer
	 * @param {Scene} scene
	 * @param {Object} terrain - { heightmap, resolution, size, outside }
	 * @param {Object} [options] - { light, lightDirection: the sun, to cast the shadow of the car; trails: Trails;
	 * lightScale: a function that returns the rendered units of 1 cd/m², for the lamps; spray: Spray;
	 * lamps: CarLamps, the light of the lamps on the spray; ocean: OceanMesh, for the light under the water }
	 */
	static async create( renderer, scene, terrain, options = {} ) {

		const [ ground, gltf ] = await Promise.all( [
			Heightfield.fromTexture( renderer, terrain.heightmap, terrain.resolution, terrain.size, terrain.outside ),
			new GLTFLoader().loadAsync( new URL( '../models/gltf/free_concept_car_003.glb', import.meta.url ).href )
		] );

		// node materials, to take the light under the water ( before the lamps clone theirs )
		if ( options.ocean ) {

			const converted = new Map();

			gltf.scene.traverse( ( o ) => {

				if ( ! o.isMesh ) return;
				if ( ! converted.has( o.material ) ) converted.set( o.material, underwater( renderer.library.fromMaterial( o.material ), options.ocean ) );
				o.material = converted.get( o.material );

			} );

		}

		const car = new Car( ground, gltf.scene );
		scene.add( car.object );

		car.trails = options.trails || null;
		car.lightScale = options.lightScale || ( () => 1 );
		car.spray = options.spray || null;
		car.lampLight = options.lamps || null;

		// the shadow of the car: a shadow map of its own about it, from the sun ( the model has a shadow baked
		// in a plane under it, that does not lie on ground that is not flat )
		if ( options.light ) {

			const light = options.light;
			light.castShadow = true;
			light.shadow.mapSize.setScalar( 2048 );
			light.shadow.camera.left = light.shadow.camera.bottom = - 6;
			light.shadow.camera.right = light.shadow.camera.top = 6;
			light.shadow.camera.near = 1;
			light.shadow.camera.far = 80;
			light.shadow.bias = - 0.0005;
			light.shadow.normalBias = 0.02;
			light.shadow.radius = 3;
			light.shadow.camera.updateProjectionMatrix();

			car.light = light;
			car.lightDirection = options.lightDirection;

			car.object.traverse( ( o ) => {

				if ( o.isMesh ) o.castShadow = o.receiveShadow = true;

			} );

		}

		return car;

	}

	constructor( ground, model ) {

		this.ground = ground;
		this.driving = false;
		this.orbitView = { yaw: 0, pitch: 0.31, distance: 7.9 }; // the camera about the car, behind it at first
		this.autopilot = null; // driving by itself, for tests: back and forth between the sand and the sea
		this.autopilotSpeed = 9; // m/s

		// the body, at the centre of mass; the model under it
		this.object = new THREE.Group();
		this.object.name = 'Car';

		model.position.copy( CENTER_OF_MASS ).negate();
		this.object.add( model );

		model.updateMatrixWorld( true );
		model.traverse( ( o ) => {

			if ( o.isSkinnedMesh ) o.skeleton.update();
			if ( o.isMesh ) o.frustumCulled = false; // the bounds of skinned parts are of the bind pose

		} );

		// stray parts of the model, far from the car ( the lamps of the scene it was made in )
		const inverse = new THREE.Matrix4().copy( model.matrixWorld ).invert();
		model.traverse( ( o ) => {

			if ( ! o.isMesh ) return;
			const center = new THREE.Box3().setFromObject( o ).getCenter( new THREE.Vector3() ).applyMatrix4( inverse );
			if ( center.length() > 4 || /light001|ground_shadow/.test( o.material.name ) ) o.visible = false;

		} );

		this._createLamps( model );

		// the wheels: their parts taken out of the skinned model, to turn about their own centre
		this.wheels = WHEELS.map( ( w ) => {

			const pivot = new THREE.Group();
			const spin = new THREE.Group();
			pivot.add( spin );
			this.object.add( pivot );

			return { ...w, pivot, spin, length: SUSPENSION_TOP, angle: 0, contact: false, load: 0, point: new THREE.Vector3() };

		} );

		this._extractWheels( model );

		// state
		this.position = new THREE.Vector3();
		this.quaternion = new THREE.Quaternion();
		this.velocity = new THREE.Vector3();
		this.angularVelocity = new THREE.Vector3();

		this.inertia = new THREE.Vector3(
			MASS / 12 * ( SIZE.y ** 2 + SIZE.z ** 2 ),
			MASS / 12 * ( SIZE.x ** 2 + SIZE.z ** 2 ),
			MASS / 12 * ( SIZE.x ** 2 + SIZE.y ** 2 )
		);

		this.steer = 0;
		this.speed = 0;
		this._time = 0;

		this._force = new THREE.Vector3();
		this._torque = new THREE.Vector3();

		this._cameraPosition = new THREE.Vector3();
		this._cameraReady = false;

		this.place( new THREE.Vector3( 561, 0, 13 ), 1.9 ); // in front of the first view of the example, side on

	}

	// the lamps: the light bar across the front and the one across the back glow, and light the scene as
	// point and spot lights ( many of them, from many cars, are cheap with ClusteredLighting )
	_createLamps( model ) {

		this.lamps = { head: [], tail: [], cover: [], headLights: [], tailLights: [] };

		model.traverse( ( o ) => {

			if ( ! o.isMesh ) return;

			if ( o.material.name === 'Material.008' ) {

				o.material = o.material.clone();
				o.material.emissive.set( 0xf4f6ff );
				this.lamps.head.push( o.material );

			} else if ( o.material.name === 'taillight_chrome' ) {

				o.material = o.material.clone();
				o.material.emissive.set( 0xff0a14 );
				this.lamps.tail.push( o.material );

			} else if ( o.material.name === 'taillight_cover' ) {

				// the red line across the back: a translucent cover, that glows too
				o.material = o.material.clone();
				o.material.emissive.set( 0xff0a14 );
				this.lamps.cover.push( o.material );

			}

		} );

		// low beams: projectors of the pattern of a low beam ( lowBeam() ), wide and flat, aimed level
		for ( const x of [ - 0.62, 0.62 ] ) {

			const light = new THREE.ProjectorLight( 0xf4f6ff, 0, 150, BEAM_ANGLE, 0.25, 2 );
			light.aspect = BEAM_ASPECT;
			light.colorNode = lowBeam;
			light.position.set( x, HEADLAMP.y, HEADLAMP.z );
			light.target.position.set( x, HEADLAMP.y, HEADLAMP.z + 30 );
			model.add( light, light.target );
			this.lamps.headLights.push( light );

		}

		this.lamps.glare = [ - 0.62, 0.62 ].map( ( x ) => {

			const strength = uniform( 0 );
			const r = uv().sub( 0.5 ).mul( 2 ).length().toVar();
			const spread = ( w ) => exp( r.div( 0.035 * w ).pow( 2 ).negate() ).add( r.div( 0.05 * w ).pow( 2 ).add( 1 ).pow( - 1.5 ).mul( 0.12 ) );

			// light added, the alpha kept: over the puffs of the spray it adds light, and covers nothing
			const material = new THREE.SpriteNodeMaterial( { transparent: true, depthWrite: false, depthTest: false, blending: THREE.CustomBlending } );
			material.blendSrc = material.blendDst = material.blendDstAlpha = THREE.OneFactor;
			material.blendSrcAlpha = THREE.ZeroFactor;
			material.sizeAttenuation = false;
			material.colorNode = vec4( vec3( spread( 1.1 ), spread( 1 ), spread( 0.9 ) ).mul( strength ).mul( smoothstep( 1, 0.85, r ) ), 0 );
			material.mrtNode = mrt( { normal: vec4( 0 ), oceanReflection: vec4( 0 ), diffuseColor: vec4( 0 ) } );

			// where the lamp is, on the car
			const anchor = new THREE.Object3D();
			anchor.position.set( x, HEADLAMP.y, HEADLAMP.z + 0.05 );
			model.add( anchor );

			// the sprite is drawn with the puffs of the spray, out of the pass of the scene: there it would write the
			// other outputs of the pass ( the normals, what the sea reflects ) all over its square, and take the
			// reflections of the sea out of it ( see _updateLamps() )
			const sprite = new THREE.Sprite( material );
			sprite.scale.setScalar( GLARE_SIZE );
			sprite.renderOrder = 20;
			sprite.frustumCulled = false;
			anchor.add( sprite );

			return { sprite, anchor, strength };

		} );

		for ( const x of [ - 0.75, 0.75 ] ) {

			const light = new THREE.PointLight( 0xff0a14, 0, 10, 2 );
			light.position.set( x, TAILLAMP.y, TAILLAMP.z - 0.1 );
			model.add( light );
			this.lamps.tailLights.push( light );

		}

	}

	// a point of the car, in the model, to the world
	_toWorld( x, y, z, target ) {

		return target.set( x, y, z ).sub( CENTER_OF_MASS ).applyQuaternion( this.quaternion ).add( this.position );

	}

	// the water and the sand the car throws up
	_throw( delta, throttle ) {

		const spray = this.spray;
		const v = this.velocity;
		const speed = v.length();
		const forward = _v1.set( 0, 0, 1 ).applyQuaternion( this.quaternion ).setY( 0 ).normalize().clone();
		const across = new THREE.Vector3( forward.z, 0, - forward.x ); // the x of the model, to its left
		const at = new THREE.Vector3(), velocity = new THREE.Vector3(), out = new THREE.Vector3();
		const submerged = this.submerged || 0;

		this._emission = this._emission || { wheels: this.wheels.map( () => ( { water: {}, dust: {} } ) ), bow: {} };

		// the splash, when the hull hits the water: as hard as it comes down, and as fast as it goes
		const impact = Math.max( - v.y, 0 ) * 1.5 + speed * 0.5;

		if ( submerged > 0 && ! ( this._wet > 0 ) && impact > 1.2 ) {

			for ( const [ x, z ] of [[ - 1, 2.2 ], [ 1, 2.2 ], [ - 1.05, 0 ], [ 1.05, 0 ], [ - 1, - 2.3 ], [ 1, - 2.3 ], [ 0, 2.5 ], [ 0, - 2.5 ]] ) {

				this._toWorld( x, 0, z, at ).setY( 0.1 );
				out.set( x, 0, z ).applyQuaternion( this.quaternion ).setY( 0 ).normalize();
				velocity.copy( v ).multiplyScalar( 0.35 ).setY( 0 ).addScaledVector( out, 1 + impact * 0.3 ).setY( 1.5 + impact * 0.5 );
				spray.splash( at, 0.5, velocity, 1 + impact * 0.25, Math.min( impact * 150, 1024 ) );

			}

		}

		this._wet = submerged;

		this.wheels.forEach( ( wheel, i ) => {

			const state = this._emission.wheels[ i ];
			const side = Math.sign( wheel.x ) || 1;
			const p = wheel.contact ? wheel.point : this._toWorld( wheel.x, WHEEL_Y - 0.4, wheel.z, at ).clone();
			const vf = Math.abs( wheel.vf || 0 ), vs = Math.abs( wheel.vs || 0 );

			// the spray of a wheel in the water, thrown back and out
			const depth = SEA_LEVEL - p.y;

			if ( depth > 0.03 && depth < 1.3 && speed > 1 ) {

				const n = emitted( state.water, Math.max( vf, speed ) * 160 * Math.min( depth * 4, 1 ), delta );
				at.set( p.x, SEA_LEVEL + 0.05, p.z );
				velocity.copy( forward ).multiplyScalar( - Math.sign( this.speed ) * speed * 0.25 ).addScaledVector( across, side * ( 0.6 + speed * 0.08 ) ).setY( 1 + speed * 0.3 );
				spray.splash( at, 0.25, velocity, 0.8 + speed * 0.1, n );

			}

			// the dust of a wheel on dry sand: as it rolls, more as it slides or spins
			if ( wheel.contact && p.y > 0.35 ) {

				const spin = throttle !== 0 && Math.abs( this.speed ) < 4 ? 40 * Math.abs( throttle ) : 0;
				const n = emitted( state.dust, vf * 2.5 + vs * 30 + spin, delta );

				// sliding sideways the tyre scrubs the sand under the car: the dust is raised low, under the body, and
				// stays about where it was raised as the car slides off it, so that it comes out from under its
				// trailing side; rolling, it is thrown back from the tyre
				const slide = Math.min( vs / 6, 1 );
				const back = - Math.sign( this.speed || 1 ) * ( 1 - slide );
				at.copy( p ).addScaledVector( forward, back * 0.35 ).addScaledVector( across, - side * 0.45 * slide ).setY( p.y + 0.15 - 0.1 * slide );
				velocity.copy( v ).multiplyScalar( 0.2 - 0.15 * slide ).addScaledVector( forward, back * ( 0.5 + spin * 0.03 ) ).setY( 0.5 - 0.3 * slide );
				spray.raise( at, 0.35 + 0.25 * slide, velocity, 0.6 + 0.2 * slide, n, _v4.copy( v ).multiplyScalar( - delta ) );

			}

		} );

		// the bow wave, when the car ploughs through the sea
		if ( submerged > 0.05 && speed > 1.5 ) {

			for ( const x of [ - 1, 1 ] ) {

				const n = emitted( this._emission.bow, speed * 120 * Math.min( submerged * 3, 1 ), delta );
				this._toWorld( x * 0.95, 0, 2.3, at ).setY( SEA_LEVEL + 0.05 );
				out.copy( across ).multiplyScalar( x ).addScaledVector( forward, 0.3 );
				velocity.copy( v ).multiplyScalar( 0.5 ).setY( 0 ).addScaledVector( out, speed * 0.35 ).setY( 0.6 + speed * 0.25 );
				spray.splash( at, 0.3, velocity, 0.6 + speed * 0.08, n );

			}

		}

		spray.update( delta, this.position );

	}

	// the lamps in the units of the scene, from their luminance ( cd/m² ) and intensity ( cd )
	_updateLamps( braking, camera ) {

		const k = this.lightScale();

		// the glare: the illuminance the lens of a headlamp gives at the camera, a share of it spread over the sprite
		const forward = _v1.set( 0, 0, 1 ).applyQuaternion( this.quaternion );
		const radius = GLARE_SIZE / 2;

		this.object.updateWorldMatrix( true, true );

		for ( const { sprite, anchor, strength } of this.lamps.glare ) {

			const at = anchor.getWorldPosition( _v2 );

			if ( this.spray !== null ) {

				if ( sprite.parent !== this.spray.particleScene ) this.spray.particleScene.add( sprite );
				sprite.position.copy( at );

			}

			const toCamera = _v3.subVectors( camera.position, at );
			const d2 = Math.max( toCamera.lengthSq(), 0.25 );
			const facing = Math.max( forward.dot( toCamera.normalize() ), 0 );
			const E = HEAD_LUMINANCE * LENS_AREA * facing / d2 * k;
			strength.value = GLARE_SHARE * E / ( radius * radius * GLARE_NORM );

			sprite.visible = strength.value > 0;

		}

		const tail = braking ? TAIL_BRAKE : TAIL;

		for ( const m of this.lamps.head ) m.emissiveIntensity = HEAD_LUMINANCE * k;
		for ( const m of this.lamps.tail ) m.emissiveIntensity = tail.luminance * k;
		for ( const m of this.lamps.cover ) m.emissiveIntensity = tail.luminance * k / m.opacity; // as it is blended
		for ( const l of this.lamps.headLights ) l.intensity = HEAD_INTENSITY * k;
		for ( const l of this.lamps.tailLights ) l.intensity = tail.intensity * k;

		const lamps = this.lampLight;

		if ( lamps !== null ) {

			this.object.updateWorldMatrix( true, true );
			this.lamps.headLights.forEach( ( l, i ) => l.getWorldPosition( lamps.heads[ i ].value ) );
			this.lamps.tailLights.forEach( ( l, i ) => l.getWorldPosition( lamps.tails[ i ].value ) );
			lamps.forward.value.set( 0, 0, 1 ).applyQuaternion( this.quaternion );
			lamps.right.value.set( - 1, 0, 0 ).applyQuaternion( this.quaternion );
			lamps.up.value.set( 0, 1, 0 ).applyQuaternion( this.quaternion );
			lamps.head.value = HEAD_INTENSITY * k;
			lamps.tail.value = tail.intensity * k;

		}

	}

	_extractWheels( model ) {

		const root = new THREE.Matrix4().copy( model.matrixWorld ).invert();
		const parts = [];

		model.traverse( ( o ) => {

			if ( ! o.isMesh ) return;

			const box = new THREE.Box3().setFromObject( o );
			const center = box.getCenter( new THREE.Vector3() ).applyMatrix4( root );
			const size = box.getSize( new THREE.Vector3() );

			const wheel = this.wheels.find( ( w ) => Math.abs( center.x - w.x ) < 0.2 && Math.abs( center.y - WHEEL_Y ) < 0.1 && Math.abs( center.z - w.z ) < 0.15 );

			if ( wheel !== undefined && Math.max( size.y, size.z ) > 0.5 ) parts.push( { mesh: o, wheel } );

		} );

		const toRoot = new THREE.Matrix4(), normalMatrix = new THREE.Matrix3();
		const v = new THREE.Vector3();

		for ( const { mesh, wheel } of parts ) {

			const geometry = mesh.geometry.clone();
			const position = geometry.attributes.position, normal = geometry.attributes.normal;

			toRoot.multiplyMatrices( root, mesh.matrixWorld );
			normalMatrix.getNormalMatrix( toRoot );

			const center = new THREE.Vector3( wheel.x, WHEEL_Y, wheel.z );

			for ( let i = 0; i < position.count; i ++ ) {

				v.fromBufferAttribute( position, i );
				if ( mesh.isSkinnedMesh ) mesh.applyBoneTransform( i, v );
				v.applyMatrix4( toRoot ).sub( center );
				position.setXYZ( i, v.x, v.y, v.z );

				if ( normal ) {

					v.fromBufferAttribute( normal, i ).applyMatrix3( normalMatrix ).normalize();
					normal.setXYZ( i, v.x, v.y, v.z );

				}

			}

			geometry.deleteAttribute( 'skinIndex' );
			geometry.deleteAttribute( 'skinWeight' );
			geometry.computeBoundingSphere();

			const part = new THREE.Mesh( geometry, mesh.material );
			wheel.spin.add( part );

			mesh.visible = false;

		}

		console.log( 'car: wheel parts', parts.length );

	}

	/** Puts the car at rest on the ground at a point, heading along an angle about y. */
	place( point, heading ) {

		const h = Math.max( this.ground.height( point.x, point.z ), SEA_LEVEL - 10 );

		this.position.set( point.x, h + CENTER_OF_MASS.y + 0.4, point.z ); // dropped from a little above
		this.quaternion.setFromAxisAngle( _v1.set( 0, 1, 0 ), heading );
		this.velocity.set( 0, 0, 0 );
		this.angularVelocity.set( 0, 0, 0 );
		this._cameraReady = false;

		this._sync();

	}

	/** Gets in in front of the camera, or out. */
	toggle( camera ) {

		this.driving = ! this.driving;

		if ( this.driving ) {

			const forward = camera.getWorldDirection( _v1 ).setY( 0 ).normalize();
			const point = _v2.copy( camera.position ).addScaledVector( forward, 8 );

			// a car already close by is driven where it is
			if ( this.position.distanceTo( point ) > 30 ) this.place( point, Math.atan2( forward.x, forward.z ) );

			this._cameraReady = false;

		}

	}

	/**
	 * Drives by itself, or stops: from where it is to the nearest sea a little deep, and back to the dry sand,
	 * over and over.
	 *
	 * @param {boolean} on
	 */
	setAutopilot( on ) {

		this.autopilot = on ? { targets: null, leg: 0, stuck: 0, reverse: 0 } : null;

	}

	// the keys the autopilot holds this frame
	_autopilotKeys( delta ) {

		const a = this.autopilot;
		const keys = new Set();

		if ( a.targets === null ) {

			// the nearest water about half a metre deep, all around
			const home = this.position.clone().setY( 0 );
			let best = null;

			for ( let i = 0; i < 48; i ++ ) {

				const angle = i / 48 * Math.PI * 2;

				for ( let d = 8; d < 300; d += 2 ) {

					const x = home.x + Math.sin( angle ) * d, z = home.z + Math.cos( angle ) * d;

					if ( this.ground.height( x, z ) < SEA_LEVEL - 0.5 ) {

						if ( best === null || d < best.d ) best = { d, angle };
						break;

					}

				}

			}

			if ( best === null ) {

				this.autopilot = null;
				return keys;

			}

			// a little further into the sea, and the dry sand as far on the other side
			const toSea = new THREE.Vector3( Math.sin( best.angle ), 0, Math.cos( best.angle ) );
			const sea = home.clone().addScaledVector( toSea, best.d + 6 );
			const sand = home.clone().addScaledVector( toSea, - Math.max( 30 - best.d, 0 ) );
			a.targets = [ sea, sand ];
			a.leg = 0;

		}

		const target = a.targets[ a.leg ];
		const to = _v1.copy( target ).sub( this.position ).setY( 0 );

		if ( to.length() < 5 ) a.leg = 1 - a.leg; // there: back the other way

		to.normalize();
		const forward = _v2.set( 0, 0, 1 ).applyQuaternion( this.quaternion ).setY( 0 ).normalize();
		const angle = Math.atan2( forward.z * to.x - forward.x * to.z, forward.dot( to ) ); // to the left, positive

		// stuck ( in the soft sand, or against the sea ): back out a little
		if ( a.reverse > 0 ) {

			a.reverse -= delta;
			keys.add( 'KeyS' );
			if ( angle > 0.1 ) keys.add( 'KeyD' ); else if ( angle < - 0.1 ) keys.add( 'KeyA' );
			return keys;

		}

		a.stuck = Math.abs( this.speed ) < 0.8 ? a.stuck + delta : 0;

		if ( a.stuck > 3 ) {

			a.stuck = 0;
			a.reverse = 1.5;

		}

		if ( angle > 0.06 ) keys.add( 'KeyA' ); else if ( angle < - 0.06 ) keys.add( 'KeyD' );

		// slower in the turns, and in the water
		const limit = this.autopilotSpeed * ( Math.abs( angle ) > 0.6 ? 0.5 : 1 ) * ( this.submerged > 0 ? 0.6 : 1 );
		if ( this.speed < limit ) keys.add( 'KeyW' ); else if ( this.speed > limit + 2 ) keys.add( 'KeyS' );

		return keys;

	}

	update( delta, keys, camera ) {

		if ( this.autopilot !== null && this.driving ) keys = this._autopilotKeys( delta );

		// the controls
		const throttleKey = keys.has( 'KeyW' ) || keys.has( 'ArrowUp' );
		const backKey = keys.has( 'KeyS' ) || keys.has( 'ArrowDown' );
		const left = keys.has( 'KeyA' ) || keys.has( 'ArrowLeft' );
		const right = keys.has( 'KeyD' ) || keys.has( 'ArrowRight' );

		let throttle = 0, brake = 0;
		const handbrake = this.driving && keys.has( 'Space' );

		if ( this.driving ) {

			if ( throttleKey ) {

				if ( this.speed < - 1 ) brake = 1; else throttle = 1;

			}

			if ( backKey ) {

				if ( this.speed > 1 ) brake = 1; else throttle = - 0.5;

			}

			if ( keys.has( 'KeyR' ) ) {

				keys.delete( 'KeyR' );
				const forward = _v1.set( 0, 0, 1 ).applyQuaternion( this.quaternion ).setY( 0 ).normalize();
				this.place( _v2.copy( this.position ), Math.atan2( forward.x, forward.z ) );

			}

		} else {

			brake = 1; // parked

		}

		// an automatic: it holds still when let go at a crawl
		if ( this.driving && ! throttleKey && ! backKey && Math.abs( this.speed ) < 1 ) brake = 1;

		// the steering, slower and narrower with speed
		const limit = MAX_STEER / ( 1 + Math.abs( this.speed ) / 12 );
		const target = this.driving ? ( ( left ? 1 : 0 ) - ( right ? 1 : 0 ) ) * limit : 0;
		this.steer += THREE.MathUtils.clamp( target - this.steer, - 2.5 * delta, 2.5 * delta );

		// the physics, in fixed steps
		this._time += delta;

		while ( this._time >= STEP ) {

			this._step( STEP, throttle, brake, handbrake );
			this._time -= STEP;

		}

		this._sync();

		this._updateLamps( this.driving && brake > 0 && Math.abs( this.speed ) > 0.5, camera );

		if ( this.spray ) this._throw( delta, throttle );

		// the shadow map follows the car
		if ( this.light ) {

			this.light.target.position.copy( this.position );
			this.light.position.copy( this.position ).addScaledVector( this.lightDirection, 40 );

		}

		// the ruts in the sand and the wake in the sea
		if ( this.trails ) {

			this._clock = ( this._clock || 0 ) + delta;
			const forward = _v1.set( 0, 0, 1 ).applyQuaternion( this.quaternion );
			this.trails.update( this._clock, this.wheels, { position: this.position, heading: Math.atan2( forward.x, forward.z ), speed: this.speed, submerged: this.submerged || 0 } );

		}

		if ( this.lookFrom !== undefined ) {

			// tests: a camera fixed relative to the car
			camera.position.copy( this.lookFrom ).applyQuaternion( this.quaternion ).add( this.position );
			camera.lookAt( this.position );

		} else if ( this.driving ) this._follow( camera, delta );

	}

	_step( dt, throttle, brake, handbrake ) {

		const p = this.position, q = this.quaternion, v = this.velocity, w = this.angularVelocity;
		const F = this._force.set( 0, - MASS * GRAVITY, 0 ), T = this._torque.set( 0, 0, 0 );

		const up = _v1.set( 0, 1, 0 ).applyQuaternion( q ).clone();
		const forwardCar = _v1.set( 0, 0, 1 ).applyQuaternion( q ).clone();

		const addForce = ( force, point ) => {

			F.add( force );
			T.add( _v4.subVectors( point, p ).cross( force ) );

		};

		const pointVelocity = ( point, target ) => target.subVectors( point, p ).crossVectors( w, target ).add( v );

		this.speed = v.dot( forwardCar );

		// the wheels
		const n = new THREE.Vector3(), mount = new THREE.Vector3(), contact = new THREE.Vector3(), vc = new THREE.Vector3();
		const down = up.clone().negate();

		for ( const wheel of this.wheels ) {

			mount.set( wheel.x, WHEEL_Y + SUSPENSION_TOP, wheel.z ).sub( CENTER_OF_MASS ).applyQuaternion( q ).add( p );

			wheel.contact = false;
			wheel.load = 0;

			if ( down.y < - 0.2 ) {

				// where the line of the suspension meets the ground
				let t = 0;

				for ( let i = 0; i < 4; i ++ ) {

					const h = this.ground.height( mount.x + down.x * t, mount.z + down.z * t );
					t = ( mount.y - h ) / - down.y;

				}

				const length = t - WHEEL_RADIUS;

				if ( length < SUSPENSION_LENGTH ) {

					wheel.contact = true;
					contact.copy( mount ).addScaledVector( down, t );
					wheel.point.copy( contact );
					this.ground.normal( contact.x, contact.z, n );

					pointVelocity( mount, vc );
					const compressing = vc.dot( down );

					let suspension = SPRING * ( SUSPENSION_LENGTH - Math.max( length, 0 ) ) + DAMPER * compressing;
					if ( length < 0 ) suspension += BUMP_STOP * - length;
					suspension = Math.max( suspension, 0 );

					wheel.length = Math.max( length, 0 );
					wheel.load = suspension * Math.max( up.dot( n ), 0 );

					addForce( _v2.copy( up ).multiplyScalar( suspension ), contact );

					// the tyre, in the plane of the ground
					const steer = wheel.front ? this.steer : 0;
					const heading = _v2.set( Math.sin( steer ), 0, Math.cos( steer ) ).applyQuaternion( q );
					const f = heading.addScaledVector( n, - heading.dot( n ) ).normalize().clone();
					const s = _v3.crossVectors( n, f ).normalize().clone(); // to the left

					pointVelocity( contact, vc );
					const vf = vc.dot( f ), vs = vc.dot( s );
					wheel.vf = vf;
					wheel.vs = vs;

					const wet = contact.y < SEA_LEVEL;
					const mu = wet ? 0.6 : 0.95;
					const grip = mu * wheel.load;

					// longitudinal: the engine on all four, the brakes, the rolling resistance
					let fx = throttle * Math.min( ENGINE_FORCE, ENGINE_POWER / Math.max( Math.abs( vf ), 1 ) ) / 4;
					const stopping = THREE.MathUtils.clamp( vf / 0.1, - 1, 1 );
					fx -= ( brake * BRAKE * grip + ( handbrake && ! wheel.front ? grip : 0 ) ) * stopping;
					fx -= ROLLING * wheel.load * stopping;

					// lateral: the slip angle, through a simple Pacejka curve
					const alpha = Math.atan2( vs, Math.max( Math.abs( vf ), 3 ) );
					const lateralGrip = handbrake && ! wheel.front ? grip * 0.45 : grip;
					let fy = - lateralGrip * Math.sin( 1.9 * Math.atan( 10 * alpha ) );

					// the friction circle
					const total = Math.hypot( fx, fy ), most = Math.max( grip, lateralGrip );
					if ( total > most && total > 0 ) {

						fx *= most / total;
						fy *= most / total;

					}

					addForce( _v2.copy( f ).multiplyScalar( fx ).addScaledVector( s, fy ), contact );

					wheel.angle += vf / WHEEL_RADIUS * dt;

				} else {

					wheel.length = SUSPENSION_LENGTH;
					wheel.angle += throttle * 30 * dt;

				}

			}

		}

		// the hull against the ground
		for ( const local of HULL ) {

			const point = _v3.copy( local ).applyQuaternion( q ).add( p );
			const h = this.ground.height( point.x, point.z );

			if ( point.y < h ) {

				this.ground.normal( point.x, point.z, n );
				pointVelocity( point, vc );

				const vn = vc.dot( n );
				const push = Math.max( ( h - point.y ) * 300000 - vn * 20000, 0 );
				const slide = vc.clone().addScaledVector( n, - vn ).multiplyScalar( - 2000 );

				addForce( _v2.copy( n ).multiplyScalar( push ).add( slide ), point.clone() );

			}

		}

		// the air
		addForce( _v2.copy( v ).multiplyScalar( - DRAG * v.length() ), p );

		// the sea: it buoys up and holds back what is under it
		const submerged = THREE.MathUtils.clamp( ( SEA_LEVEL - ( p.y - 0.5 ) ) / 1.2, 0, 1 );
		this.submerged = submerged;

		if ( submerged > 0 ) {

			F.y += submerged * MASS * GRAVITY * 0.7;
			F.addScaledVector( v, - 2500 * submerged );
			T.addScaledVector( w, - 3000 * submerged );

		}

		// integrate ( semi-implicit Euler )
		v.addScaledVector( F, dt / MASS );

		// the torque in the frame of the body, through the inverse of the inertia
		const local = _v2.copy( T ).applyQuaternion( _q.copy( q ).invert() );
		local.set( local.x / this.inertia.x, local.y / this.inertia.y, local.z / this.inertia.z ).applyQuaternion( q );
		w.addScaledVector( local, dt );

		p.addScaledVector( v, dt );

		const angle = w.length() * dt;

		if ( angle > 0 ) {

			_q.setFromAxisAngle( _v2.copy( w ).normalize(), angle );
			q.premultiply( _q ).normalize();

		}

	}

	_sync() {

		this.object.position.copy( this.position );
		this.object.quaternion.copy( this.quaternion );

		for ( const wheel of this.wheels ) {

			wheel.pivot.position.set( wheel.x, WHEEL_Y + SUSPENSION_TOP - wheel.length, wheel.z ).sub( CENTER_OF_MASS );
			wheel.pivot.rotation.set( 0, wheel.front ? this.steer : 0, 0 );
			wheel.spin.rotation.set( wheel.angle, 0, 0 );

		}

	}

	_follow( camera, delta ) {

		const forward = _v1.set( 0, 0, 1 ).applyQuaternion( this.quaternion ).setY( 0 );
		if ( forward.lengthSq() < 1e-4 ) forward.set( 0, 0, 1 );
		forward.normalize();

		// the camera orbits the car: about it by the yaw from behind, above it by the pitch
		const o = this.orbitView;
		const behind = _v3.copy( forward ).negate().applyAxisAngle( _v4.set( 0, 1, 0 ), o.yaw );
		const desired = _v2.copy( this.position ).addScaledVector( behind, Math.cos( o.pitch ) * o.distance ).add( _v4.set( 0, Math.sin( o.pitch ) * o.distance, 0 ) );
		desired.y = Math.max( desired.y, this.ground.height( desired.x, desired.z ) + 0.8, SEA_LEVEL + 0.6 );

		if ( this._cameraReady === false ) {

			this._cameraPosition.copy( desired );
			this._cameraReady = true;

		}

		this._cameraPosition.lerp( desired, 1 - Math.exp( - delta * 5 ) );

		camera.position.copy( this._cameraPosition );
		camera.lookAt( _v3.copy( this.position ).addScaledVector( forward, 3 * Math.max( Math.cos( o.yaw ), 0 ) ).add( _v4.set( 0, 0.8, 0 ) ) );

	}

	/**
	 * Turns the camera about the car, as the mouse is dragged.
	 *
	 * @param {number} dx - px
	 * @param {number} dy - px
	 */
	orbit( dx, dy ) {

		const o = this.orbitView;
		o.yaw -= dx * 0.005;
		o.pitch = THREE.MathUtils.clamp( o.pitch + dy * 0.004, - 0.05, 1.4 );

	}

	/**
	 * Brings the camera nearer or further, as the wheel turns.
	 *
	 * @param {number} delta - of the wheel
	 */
	zoom( delta ) {

		const o = this.orbitView;
		o.distance = THREE.MathUtils.clamp( o.distance * Math.exp( delta * 0.001 ), 3, 30 );

	}

}
