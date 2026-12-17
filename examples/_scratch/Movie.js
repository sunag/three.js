import * as THREE from 'three/webgpu';

/**
 * A take to play again and again, for tests: the car comes down the beach along the water, the mountains across the
 * sea, the camera after it, while the sky clouds over and clears up; at a point in front of a camera fixed on the beach
 * it drifts round and round as the sun sets, the hours going faster, and once it is night it goes on down the beach,
 * the camera after it again, through the night to the next sunrise, the moon rising where the sun rises.
 *
 * Edit SCENE to change the take: the steps of the timeline start at `at` seconds, the rest follows the car.
 */
export const SCENE = {

	// the camera fixed on the beach, for the drift
	camera: { position: [ 551.984, 3.005, - 1.104 ], quaternion: [ 0.01020, 0.94685, 0.03017, - 0.32009 ], fov: 55 },

	// the camera after the car: behind it, to its right ( the side of the land ) by the yaw ( rad ), above it by the pitch,
	// looking past it to the sea and the mountains
	follow: { yaw: 0.55, pitch: 0.16, distance: 9 },

	// s, from one camera to the other; the fixed one once the car is that near the drift ( m ), the one after it again a
	// while after the car leaves ( s )
	blend: 2.5,
	cut: { near: 28, after: 2.5 },

	// once the drift begins the fixed camera draws back, far ( m ) over `over` s, smoothly, rising by `rise` a metre
	dolly: { far: 28, over: 11, rise: 0.12 },

	// from `at` s the camera after the car goes round behind it, by the angle ( rad; less than 0: from the side of the
	// land to that of the sea ), never to its front, where the lamps would blind it, and back for the sunrise, over `span` s
	orbit: { at: 33, angle: - 1.8, span: 15 },

	// down the beach a few metres from the water, to the drift: its last point is where the drift begins
	approach: {
		speed: 9, // m/s
		path: [[ 564.7, - 108.5 ], [ 571.4, - 97.5 ], [ 576.8, - 85.1 ], [ 579.9, - 70.3 ], [ 577.7, - 49.1 ], [ 571.7, - 25.2 ], [ 567.5, - 8 ], [ 566.3, 2 ], [ 566, 13 ]]
	},

	// round and round a point, the centre on its right ( side - 1; 1: on its left ), at the speed ( m/s ), the nose into
	// the turn by an angle ( rad ) that swings from the least to the most and back every swing ( s ); until the hour, then
	// the nose straightens ( s ) and the car leaves the circle where it came in
	drift: { center: [ 558, 13 ], radius: 8, side: - 1, speed: 9, angle: [ 0.3, 0.8 ], swing: 3.2, until: 18.6, straighten: 2 },

	// on down the beach, from where the drift began
	away: {
		speed: 9,
		path: [[ 566, 13 ], [ 565.1, 24.9 ], [ 562.3, 42.5 ], [ 560.1, 56.9 ], [ 559.2, 68.5 ], [ 559.2, 78.4 ], [ 560, 87.3 ], [ 561.5, 95.5 ], [ 563.6, 103.5 ],
			[ 566.1, 111.6 ], [ 569.3, 120 ], [ 573.1, 129 ], [ 577.1, 138.9 ], [ 581.3, 149.8 ], [ 585.3, 162 ], [ 591, 176.4 ], [ 595.3, 185.2 ], [ 601.2, 195.7 ],
			[ 608.5, 208.2 ], [ 615.4, 221.8 ], [ 619.5, 234.8 ], [ 620.9, 246.7 ], [ 619.6, 257.1 ], [ 616.7, 266.7 ], [ 612.3, 275.4 ], [ 606.9, 283.1 ],
			[ 600.6, 290.2 ], [ 593.8, 296.7 ], [ 586.4, 302.8 ], [ 578.9, 308.6 ], [ 571, 314 ]]
	},

	time: 16.9,
	hoursPerSecond: 0.04, // the hour goes on slowly all through the take, the time lapse faster
	weather: 'clear',

	// the moon on the path of the sun, hours behind it: it rises where the sun rises, after the sun sets ( 12 h: as it sets )
	moonLag: 13.5,

	timeline: [
		{ at: 1.5, weather: 'overcast', over: 5 },
		{ at: 9, weather: 'almost clear', over: 8 },
		{ at: 30, weather: 'thin', over: 10 } // in the dark: hardly a cloud to cast its shade on the sand at sunrise
	],

	// from the start of the drift to the next morning, through the night: slower by `slowBy` about the hours of `slow`
	// ( the sun setting and the moon rising, the sun rising ), the clouds faster by `clouds`
	lapse: { to: 6.6, hoursPerSecond: 1.2, slow: [[ 17.6, 20.6 ], [ 5.2, 6.6 ]], slowBy: 7, ease: 2, clouds: 40 },

	tail: 3 // s after the time lapse, to the end of the take

};

// a sky with hardly a cloud, for the end of the clearing
const ALMOST_CLEAR = { coverage: 0.05, cirrus: 0.25, cirrocumulus: 0.04, turbidity: 0.9, visibility: 35, windSpeed: 1 };

// thinner still: the high veils, a few small clouds
const THIN = { ...ALMOST_CLEAR, coverage: 0.02, cirrus: 0.35, cirrocumulus: 0.02 };

const LOOK_AHEAD = 8; // m, along the path, the point the car steers to

const _v1 = /*@__PURE__*/ new THREE.Vector3();
const _v2 = /*@__PURE__*/ new THREE.Vector3();
const _v3 = /*@__PURE__*/ new THREE.Vector3();
const _q = /*@__PURE__*/ new THREE.Quaternion();
const _up = /*@__PURE__*/ new THREE.Vector3( 0, 1, 0 );

// the hours a second of a time lapse at an hour: slower within its slow hours, smoothly over half an hour
function lapseRate( lapse, hour ) {

	let slow = 0;

	for ( const [ from, to ] of lapse.slow || [] ) {

		const inside = Math.min( THREE.MathUtils.smoothstep( hour, from - 0.5, from ), 1 - THREE.MathUtils.smoothstep( hour, to, to + 0.5 ) );
		slow = Math.max( slow, inside );

	}

	return lapse.hoursPerSecond / ( 1 + ( lapse.slowBy - 1 ) * slow );

}

// the heading ( about y, from +z ) of the car
function headingOf( car ) {

	const forward = _v3.set( 0, 0, 1 ).applyQuaternion( car.quaternion );
	return Math.atan2( forward.x, forward.z );

}

function wrapAngle( a ) {

	return a - Math.round( a / ( Math.PI * 2 ) ) * Math.PI * 2;

}

export class Movie {

	/**
	 * @param {Object} api - car, camera, the time of day ( getTime, setTime ), the weather ( presets, setWeather ),
	 * setMoonLag ( null: the real moon ), setCloudTime ( how much faster the clouds drift )
	 */
	constructor( api ) {

		this.api = api;
		this.scene = SCENE;

		this.playing = false;
		this.loop = false;
		this.elapsed = 0; // s since the start of the take
		this.clock = ''; // the time of the take, the part and the hour, to show
		this.keys = new Set(); // the keys the car is driven with

		this._steps = [];
		this._part = 'approach'; // approach, drift, away, then end
		this._partTime = 0; // s since the part began
		this._segment = 0; // of the path the car follows
		this._lapse = null;
		this._tail = 0;
		this._shot = 0; // 0: the camera after the car, 1: the fixed one; on the way from one to the other
		this._shotTarget = 0;
		this._orbitView = null; // the car's own, while the take goes on
		this._dolly = 0; // m, the fixed camera back from where it is
		this._driftAt = - 1; // s, the time of the take the drift began

		this._drift = { around: 0, radius: 0, speed: 0, run: 0, slip: 0, yawOffset: 0, leaving: - 1 };

	}

	play() {

		const { api, scene } = this;
		const { car } = api;

		this.playing = true;
		this.elapsed = 0;
		this._steps = scene.timeline.map( ( step ) => ( { ...step, done: false } ) );
		this._lapse = null;
		this._tail = 0;
		this.keys.clear();

		if ( car.driving === false ) car.toggle( api.camera );
		car.setAutopilot( false );

		// the camera after the car
		if ( this._orbitView === null ) this._orbitView = { ...car.orbitView };
		Object.assign( car.orbitView, scene.follow );
		this._shot = this._shotTarget = 0;
		this._dolly = 0;
		this._driftAt = - 1;

		// the start of the way down the beach, heading along it
		const [ a, b ] = scene.approach.path;
		car.place( _v1.set( a[ 0 ], 0, a[ 1 ] ), Math.atan2( b[ 0 ] - a[ 0 ], b[ 1 ] - a[ 1 ] ) );
		this._begin( 'approach' );

		api.setCloudTime( 1 );
		api.setMoonLag( scene.moonLag );
		api.setTime( scene.time );
		api.setWeather( this._weather( scene.weather ), 0.01 );

	}

	stop() {

		this.playing = false;
		this.keys.clear();
		this.api.setCloudTime( 1 );
		this.api.setMoonLag( null );

		if ( this._orbitView !== null ) {

			Object.assign( this.api.car.orbitView, this._orbitView );
			this._orbitView = null;

		}

	}

	toggle() {

		if ( this.playing ) this.stop(); else this.play();

	}

	// before the car moves
	update( delta ) {

		if ( this.playing === false ) return;

		const { api, scene } = this;

		this.elapsed += delta;
		this._partTime += delta;

		for ( const step of this._steps ) {

			if ( step.done || this.elapsed < step.at ) continue;

			step.done = true;
			if ( step.weather !== undefined ) api.setWeather( this._weather( step.weather ), step.over || 0.01 );

		}

		this._updateHour( delta );

		// the car
		this.keys.clear();

		if ( this._part === 'approach' ) {

			const path = scene.approach.path;
			const entry = path[ path.length - 1 ];
			const distance = Math.hypot( api.car.position.x - entry[ 0 ], api.car.position.z - entry[ 1 ] );

			if ( distance < scene.cut.near ) this._shotTarget = 1;

			// there, or past it
			if ( distance < 1.5 || ( this._segment === path.length - 2 && this._along( path ) >= 1 ) ) {

				this._begin( 'drift' );
				this._startDrift();
				this._driftAt = this.elapsed;

			} else {

				this._steer( path, scene.approach.speed );

			}

		}

		if ( this._part === 'drift' ) {

			if ( this._updateDrift( delta ) ) {

				this._begin( 'away' );

			}

		}

		if ( this._part === 'away' || this._part === 'end' ) {

			this._steer( scene.away.path, scene.away.speed );
			if ( this._partTime > scene.cut.after ) this._shotTarget = 0;

		}

		// the fixed camera drawing back, the one after the car going round it
		const dolly = scene.dolly, orbit = scene.orbit;
		if ( this._driftAt >= 0 ) this._dolly = dolly.far * THREE.MathUtils.smoothstep( this.elapsed - this._driftAt, 0, dolly.over );

		const round = THREE.MathUtils.clamp( ( this.elapsed - orbit.at ) / orbit.span, 0, 1 );
		api.car.orbitView.yaw = scene.follow.yaw + orbit.angle * ( 0.5 - 0.5 * Math.cos( round * Math.PI * 2 ) );

		// the cameras, from one to the other
		const step = delta / scene.blend;
		this._shot = this._shotTarget > this._shot ? Math.min( this._shot + step, 1 ) : Math.max( this._shot - step, 0 );

		const hour = api.getTime();
		this.clock = this.elapsed.toFixed( 1 ) + ' s, ' + this._part + ', ' + Math.floor( hour ) + ':' + String( Math.floor( hour % 1 * 60 ) ).padStart( 2, '0' );

		// the end: a while after the time lapse is over
		if ( this._part === 'end' ) {

			this._tail += delta;

			if ( this._tail >= scene.tail ) {

				if ( this.loop ) this.play(); else this.stop();

			}

		}

	}

	// after the car moves: the camera after it ( placed by the car ), toward the fixed one
	applyCamera( camera ) {

		if ( this.playing === false ) return;

		const c = this.scene.camera;
		const w = THREE.MathUtils.smoothstep( this._shot, 0, 1 );

		if ( w > 0 ) {

			// back along its view, a little up, above the ground
			const fixed = _q.fromArray( c.quaternion );
			const back = _v2.set( 0, 0, 1 ).applyQuaternion( fixed ).setY( 0 ).normalize();
			const at = _v1.fromArray( c.position ).addScaledVector( back, this._dolly );
			at.y = Math.max( at.y + this._dolly * this.scene.dolly.rise, this.api.car.ground.height( at.x, at.z ) + 1.5 );

			camera.position.lerp( at, w );
			camera.quaternion.slerp( fixed, w );

		}

		if ( camera.fov !== c.fov ) {

			camera.fov = c.fov;
			camera.updateProjectionMatrix();

		}

	}

	_begin( part ) {

		this._part = part;
		this._partTime = 0;
		this._segment = 0;

	}

	// the hour: slowly, or in the time lapse ( from the start of the drift ) on and on, across midnight, to its hour
	_updateHour( delta ) {

		const { api, scene } = this;
		const base = scene.hoursPerSecond || 0;

		if ( this._lapse ) { // null before it, false after it

			const lapse = this._lapse;
			lapse.time += delta;

			const rate = Math.max( base, lapseRate( lapse, lapse.hour % 24 ) * THREE.MathUtils.smoothstep( lapse.time, 0, lapse.ease ) );
			const hour = Math.min( lapse.hour + rate * delta, lapse.end );

			// the clouds faster with the hours, much less in the slow hours, that their shade does not race over the sand
			const fast = rate / lapse.hoursPerSecond;
			api.setCloudTime( hour < lapse.end ? Math.max( 1, 1 + ( lapse.clouds - 1 ) * fast * fast ) : 1 );

			lapse.hour = hour;
			api.setTime( hour % 24 );

			if ( hour >= lapse.end ) this._lapse = false; // over

		} else if ( base > 0 ) {

			api.setTime( ( api.getTime() + base * delta ) % 24 );

		}

		if ( this._lapse === false && this._part === 'away' ) this._part = 'end'; // on its way, to the end of the take

	}

	_weather( name ) {

		if ( typeof name !== 'string' ) return name;
		if ( name === 'almost clear' ) return { ...this.api.presets.clear, ...ALMOST_CLEAR };
		if ( name === 'thin' ) return { ...this.api.presets.clear, ...THIN };
		return this.api.presets[ name ];

	}

	// how far along its segment of the path the car is, 0..1 ( beyond, past it )
	_along( path ) {

		const p = this.api.car.position;
		const a = path[ this._segment ], b = path[ this._segment + 1 ];
		const dx = b[ 0 ] - a[ 0 ], dz = b[ 1 ] - a[ 1 ];
		return ( ( p.x - a[ 0 ] ) * dx + ( p.z - a[ 1 ] ) * dz ) / ( dx * dx + dz * dz );

	}

	// along a path, by the keys, as the autopilot drives: toward a point a little ahead on it, at a speed
	_steer( path, speed ) {

		const { car } = this.api;
		const keys = this.keys;

		while ( this._segment < path.length - 2 && this._along( path ) >= 1 ) this._segment ++;

		// the point ahead: from where the car is along its segment, on and on along the path
		let t = THREE.MathUtils.clamp( this._along( path ), 0, 1 );
		let i = this._segment, left = LOOK_AHEAD;
		const target = _v1;

		for ( ; ; ) {

			const a = path[ i ], b = path[ i + 1 ];
			const length = Math.hypot( b[ 0 ] - a[ 0 ], b[ 1 ] - a[ 1 ] );
			const rest = ( 1 - t ) * length;

			if ( rest >= left || i === path.length - 2 ) {

				const u = t + left / length; // beyond the end of the path: on along its last segment
				target.set( a[ 0 ] + ( b[ 0 ] - a[ 0 ] ) * u, 0, a[ 1 ] + ( b[ 1 ] - a[ 1 ] ) * u );
				break;

			}

			left -= rest;
			i ++;
			t = 0;

		}

		const to = target.sub( car.position ).setY( 0 ).normalize();
		const forward = _v2.set( 0, 0, 1 ).applyQuaternion( car.quaternion ).setY( 0 ).normalize();
		const angle = Math.atan2( forward.z * to.x - forward.x * to.z, forward.dot( to ) ); // to the left, positive

		if ( angle > 0.04 ) keys.add( 'KeyA' ); else if ( angle < - 0.04 ) keys.add( 'KeyD' );

		const limit = speed * ( Math.abs( angle ) > 0.6 ? 0.5 : 1 );
		if ( car.speed < limit ) keys.add( 'KeyW' ); else if ( car.speed > limit + 2 ) keys.add( 'KeyS' );

	}

	// the drift takes the car from where it is: on to the circle, up to its speed, the nose into the turn, smoothly
	_startDrift() {

		const { car } = this.api;
		const drift = this.scene.drift;
		const d = this._drift;
		const p = car.position;

		d.around = Math.atan2( p.z - drift.center[ 1 ], p.x - drift.center[ 0 ] );
		d.radius = Math.hypot( p.x - drift.center[ 0 ], p.z - drift.center[ 1 ] );
		d.speed = Math.max( car.speed, 0 );
		d.run = 0;
		d.slip = 0;
		d.leaving = - 1;
		d.exit = d.around; // it leaves where it came in

		// the heading of the car against that of the circle there
		const radial = _v1.set( Math.cos( d.around ), 0, Math.sin( d.around ) );
		const tangent = _v2.set( radial.z, 0, - radial.x ).multiplyScalar( drift.side );
		d.yawOffset = wrapAngle( headingOf( car ) - Math.atan2( tangent.x, tangent.z ) );

		// the hours faster from now on
		const hour = this.api.getTime();
		const lapse = this.scene.lapse;
		this._lapse = { ...lapse, hour, time: 0, end: lapse.to > hour ? lapse.to : lapse.to + 24 }; // across midnight

	}

	// round and round the point, sideways: the place on the circle, the speed and the turn of the car are set before
	// each step of the physics, which keeps the rest ( the springs, the roll, the wheels, the dust ); the nose swings
	// into the turn and back, by the angle of the slide, every swing. True once the car has left the circle
	_updateDrift( delta ) {

		const { car } = this.api;
		const drift = this.scene.drift;
		const d = this._drift;
		const side = drift.side;
		const keys = this.keys;

		d.run += delta;

		// once it is late enough, the nose straightens, then the car leaves where it came in
		if ( d.leaving < 0 && this.api.getTime() >= drift.until && this.api.getTime() < drift.until + 6 ) d.leaving = 0;
		if ( d.leaving >= 0 ) d.leaving += delta;

		const into = THREE.MathUtils.smoothstep( d.run, 0, 1.5 ) * ( d.leaving >= 0 ? 1 - THREE.MathUtils.smoothstep( d.leaving, 0, drift.straighten ) : 1 );

		const follow = 1 - Math.exp( - delta * 3 );
		d.speed += ( drift.speed - d.speed ) * follow;
		d.radius += ( drift.radius - d.radius ) * follow;
		d.yawOffset *= 1 - follow;

		const turn = d.speed / d.radius;
		const before = d.around;
		d.around -= side * turn * delta;

		const phase = 0.5 - 0.5 * Math.cos( d.run / drift.swing * Math.PI * 2 );
		const slip = ( drift.angle[ 0 ] + ( drift.angle[ 1 ] - drift.angle[ 0 ] ) * phase * phase ) * into;
		const slipRate = slip - d.slip;
		d.slip = slip;

		const radial = _v1.set( Math.cos( d.around ), 0, Math.sin( d.around ) );
		const tangent = _v2.set( radial.z, 0, - radial.x ).multiplyScalar( side );
		const yaw = Math.atan2( tangent.x, tangent.z ) + side * slip + d.yawOffset;

		const p = car.position;
		p.x = drift.center[ 0 ] + radial.x * d.radius;
		p.z = drift.center[ 1 ] + radial.z * d.radius;

		car.velocity.x = tangent.x * d.speed;
		car.velocity.z = tangent.z * d.speed;

		// the turn about the vertical alone: the tilt is the physics'
		_q.setFromAxisAngle( _up, yaw - headingOf( car ) );
		car.quaternion.premultiply( _q );

		// past where it came in, straight again: off it goes, on its own
		const lap = Math.PI * 2;
		const passed = Math.floor( ( before - d.exit ) / lap ) !== Math.floor( ( d.around - d.exit ) / lap );

		if ( d.leaving > drift.straighten && passed ) {

			car.angularVelocity.y = 0;
			return true;

		}

		car.angularVelocity.y = side * ( turn + slipRate / Math.max( delta, 1e-3 ) );

		// the wheel against the slide, the throttle down
		keys.add( 'KeyW' );
		if ( slip > 0.25 ) keys.add( side > 0 ? 'KeyD' : 'KeyA' );

		return false;

	}

}
