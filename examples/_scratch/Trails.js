import * as THREE from 'three/webgpu';
import { Fn, If, abs, clamp, dot, exp, float, floor, instanceIndex, instancedArray, int, length, max, min, mix, select, sin, smoothstep, storage, uniform, vec2, vec4 } from 'three/tsl';

// A map of the ground around the car that wraps: a world texel c is kept at c mod N, with the tile of the
// world it is in, floor( c / N ), so what is read is checked to be of that place. No clearing is needed
// as the car moves on: an old texel is replaced only where it is written again, from N texels away.
class WorldMap {

	constructor( resolution, texel ) {

		this.resolution = resolution;
		this.texel = texel;

		// x = value, y = time it was written, zw = tile
		this.buffer = instancedArray( resolution * resolution, 'vec4' );
		this.reader = storage( this.buffer.value, 'vec4', resolution * resolution ).toReadOnly();

	}

	// the slot of an integer world texel, and its tile
	slot( c ) {

		const N = this.resolution;
		const tile = floor( c.div( N ) );
		const local = c.sub( tile.mul( N ) );

		return { index: int( local.y ).mul( N ).add( int( local.x ) ), tile };

	}

	// what was written at a world texel, x and time, or nothing
	fetch( c, reader ) {

		const { index, tile } = this.slot( c );
		const v = reader.element( index );
		const here = v.z.equal( tile.x ).and( v.w.equal( tile.y ) );

		return select( here, v.xy, vec2( 0, - 1e6 ) );

	}

	// bilinear: the value, the time of the nearest texel and the gradient of the value
	sample( xz, decay = null ) {

		const g = xz.div( this.texel ).sub( 0.5 );
		const base = floor( g ).toVar();
		const f = g.sub( base ).toVar();

		const read = ( x, y ) => {

			const v = this.fetch( base.add( vec2( x, y ) ), this.reader ).toVar();
			return decay === null ? v : vec2( decay( v ), v.y );

		};

		const a = read( 0, 0 ), b = read( 1, 0 ), c = read( 0, 1 ), d = read( 1, 1 );

		const value = mix( mix( a.x, b.x, f.x ), mix( c.x, d.x, f.x ), f.y );
		const time = max( max( a.y, b.y ), max( c.y, d.y ) );
		const dx = mix( b.x.sub( a.x ), d.x.sub( c.x ), f.y ).div( this.texel );
		const dz = mix( c.x.sub( a.x ), d.x.sub( b.x ), f.x ).div( this.texel );

		return vec4( value, time, dx, dz );

	}

}

const TRACK_TEXEL = 0.05; // m
const TRACK_RESOLUTION = 1024; // 51 m of the ground
const TRACK_REACH = 64; // texels written about a wheel each frame, 3.2 m: up to 190 km/h at 60 fps
const TYRE_HALF_WIDTH = 0.12; // m

const WAKE_TEXEL = 0.2; // m
const WAKE_RESOLUTION = 512; // 102 m of the sea
const WAKE_REACH = 48; // texels about the car, 9.6 m
const WAKE_LIFE = 4; // s, of the foam

/**
 * The tracks of the tyres in the sand, and the wake of the car in the sea. The ruts are a field of heights
 * in a wrapping map about the car, written from the contact of each tyre ( a rounded rut with the sand it
 * pushed out on its sides ); the sand reads their slope and shades them as relief. The swash fills them in.
 * The wake is a field of foam the hull leaves in the water, read by the ocean as `foamNode`.
 */
export class Trails {

	constructor( renderer ) {

		this.renderer = renderer;
		this.time = uniform( 0 );

		this.tracks = new WorldMap( TRACK_RESOLUTION, TRACK_TEXEL );
		this.wake = new WorldMap( WAKE_RESOLUTION, WAKE_TEXEL );

		// the tyres: x0, z0, x1, z1 of the stretch rolled this frame, and the depth of the rut
		this._tyres = [ 0, 1, 2, 3 ].map( () => {

			const tyre = { segment: uniform( new THREE.Vector4() ), depth: uniform( 0 ) };
			tyre.compute = this._createTyre( tyre );
			return tyre;

		} );

		// the hull in the water: x, z, heading and the foam it makes
		this._hull = uniform( new THREE.Vector4() );
		this._hullCompute = this._createHull();

		this._last = [ null, null, null, null ];

	}

	_createTyre( { segment, depth } ) {

		const map = this.tracks;

		return Fn( () => {

			const R = TRACK_REACH;
			const p0 = segment.xy, p1 = segment.zw;
			const center = floor( p0.add( p1 ).mul( 0.5 ).div( TRACK_TEXEL ) );
			const c = center.add( vec2( float( instanceIndex.mod( R ) ), float( instanceIndex.div( R ) ) ) ).sub( R / 2 ).toVar();
			const p = c.add( 0.5 ).mul( TRACK_TEXEL );

			// the distance to the stretch the tyre rolled
			const along = p1.sub( p0 );
			const t = clamp( dot( p.sub( p0 ), along ).div( max( dot( along, along ), 1e-8 ) ), 0, 1 );
			const d = length( p.sub( p0.add( along.mul( t ) ) ) ).div( TYRE_HALF_WIDTH ).toVar();

			If( d.lessThan( 1.8 ), () => {

				const { index, tile } = map.slot( c );
				const old = map.fetch( c, map.buffer ).toVar();

				// a rounded rut under the tyre, and the sand it pushed up beside it
				const rut = depth.mul( d.mul( d ).oneMinus() ).negate();
				const berm = depth.mul( 0.35 ).mul( sin( d.sub( 1 ).div( 0.8 ).mul( Math.PI ) ) );

				const h = select( d.lessThan( 1 ), min( old.x, rut ), select( old.x.lessThan( - 0.002 ), old.x, max( old.x, berm ) ) );

				map.buffer.element( index ).assign( vec4( h, select( d.lessThan( 1 ), this.time, old.y ), tile ) );

			} );

		} )().compute( TRACK_REACH * TRACK_REACH, [ 64 ] );

	}

	_createHull() {

		const map = this.wake;
		const hull = this._hull;

		return Fn( () => {

			const R = WAKE_REACH;
			const center = floor( hull.xy.div( WAKE_TEXEL ) );
			const c = center.add( vec2( float( instanceIndex.mod( R ) ), float( instanceIndex.div( R ) ) ) ).sub( R / 2 ).toVar();
			const p = c.add( 0.5 ).mul( WAKE_TEXEL ).sub( hull.xy );

			// in the frame of the car, z forward
			const s = sin( hull.z ), co = sin( hull.z.add( Math.PI / 2 ) );
			const local = vec2( p.x.mul( co ).sub( p.y.mul( s ) ), p.x.mul( s ).add( p.y.mul( co ) ) );

			// the water the hull pushes aside, a band along its sides that is widest at the bow, and the
			// water churned behind its stern; the hull itself hides the water inside it
			const outside = max( abs( local.x ).sub( 0.95 ), abs( local.y ).sub( 2.3 ) );
			const bow = smoothstep( - 1, 2.3, local.y );
			const band = smoothstep( bow.mul( 0.5 ).add( 0.25 ), 0, outside.abs() ).mul( bow.mul( 0.6 ).add( 0.4 ) );
			const stern = smoothstep( - 2, - 2.6, local.y ).mul( smoothstep( 1.1, 0.5, abs( local.x ) ) ).mul( 0.7 );
			const foam = max( band, stern ).mul( hull.w ).toVar();

			If( foam.greaterThan( 0.01 ), () => {

				const { index, tile } = map.slot( c );
				const old = map.fetch( c, map.buffer ).toVar();
				const left = old.x.mul( exp( this.time.sub( old.y ).div( - WAKE_LIFE ) ) );

				If( foam.greaterThan( left ), () => {

					map.buffer.element( index ).assign( vec4( foam, this.time, tile ) );

				} );

			} );

		} )().compute( WAKE_REACH * WAKE_REACH, [ 64 ] );

	}

	/**
	 * The ruts at a world xz: x = height ( negative in a rut ), y = time made, zw = slope.
	 *
	 * @param {Node<vec2>} xz
	 * @return {Node<vec4>}
	 */
	tracksAt( xz ) {

		return this.tracks.sample( xz );

	}

	/**
	 * The foam of the wake at a world xz, 0..1: for `ocean.foamNode`.
	 *
	 * @param {Node<vec2>} xz
	 * @return {Node<float>}
	 */
	wakeAt( xz ) {

		return this.wake.sample( xz, ( v ) => v.x.mul( exp( this.time.sub( v.y ).div( - WAKE_LIFE ) ) ) ).x;

	}

	/**
	 * Writes the tracks and the wake of a frame.
	 *
	 * @param {number} time - s
	 * @param {Array<Object>} wheels - { contact, point, load }
	 * @param {Object} hull - { position, heading, speed, submerged }
	 */
	update( time, wheels, hull ) {

		this.time.value = time;

		for ( let i = 0; i < wheels.length && i < 4; i ++ ) {

			const wheel = wheels[ i ];

			if ( wheel.contact === false ) {

				this._last[ i ] = null;
				continue;

			}

			const p = wheel.point;
			const last = this._last[ i ] || p;

			// a long jump ( placed, or a frame too long ): start again where it is
			const from = last.distanceTo( p ) > ( TRACK_REACH / 2 - 4 ) * TRACK_TEXEL ? p : last;

			// soft dry sand gives most, the wet sand of the swash little, under the water a little more
			const sinkage = p.y > 0.5 ? 0.035 : ( p.y > - 0.1 ? 0.012 : 0.02 );
			const weight = THREE.MathUtils.clamp( wheel.load / 3700, 0.3, 1.6 ); // of the static load

			const tyre = this._tyres[ i ];
			tyre.segment.value.set( from.x, from.z, p.x, p.z );
			tyre.depth.value = sinkage * weight;

			this.renderer.compute( tyre.compute );

			this._last[ i ] = p.clone();

		}

		if ( hull.submerged > 0 && Math.abs( hull.speed ) > 0.3 ) {

			this._hull.value.set( hull.position.x, hull.position.z, hull.heading, Math.min( Math.abs( hull.speed ) / 12, 0.3 ) * Math.min( hull.submerged * 3, 1 ) );
			this.renderer.compute( this._hullCompute );

		}

	}

}
