import { Fn, abs, clamp, convertToTexture, dot, float, fract, hash, length, luminance, max, mix, screenCoordinate, screenSize, screenUV, smoothstep, time, uniform, vec2, vec3, vec4 } from 'three/tsl';

const DISPERSION_TAPS = 7;
const STREAK_TAPS = 48; // each side, a texel of a quarter of the resolution apart

/**
 * A look of film from the eighties and nineties: a lens that bends and splits the colours toward its edges, the
 * halation of the film about bright lights and the streak of an anamorphic lens on the brightest, then a grade of
 * the film, warm in the lights and teal in the shadows, its blacks a little faded, a vignette and a fine grain.
 *
 * ```js
 * const retro = new Retro();
 * const lensed = retro.lens( hdrColor, bloomPass, exposure ); // in scene-linear light, before the exposure
 * renderPipeline.outputNode = retro.grade( displayColor ); // after the tone mapping
 * ```
 */
export class Retro {

	constructor() {

		/** 0 turns the look off, 1 on. */
		this.amount = uniform( 1 );

		/** The lateral chromatic aberration, at the corners: a fraction of the distance from the centre. */
		this.aberration = uniform( 0.008 );

		/** Barrel distortion: the image is pushed out by this times r². */
		this.distortion = uniform( 0.06 );

		/** The red glow of the film about bright lights, a share of the bloom. */
		this.halation = uniform( 0.34 );

		/** The horizontal streak of the brightest lights. */
		this.streak = uniform( 0.08 );

		/** The luminance, after the exposure, above which a light streaks. */
		this.streakThreshold = uniform( 3 );

		/** The film grain. */
		this.grain = uniform( 0.035 );

		/** The darkening of the corners. */
		this.vignette = uniform( 0.35 );

		/** How faded the blacks are. */
		this.fade = uniform( 0.035 );

	}

	/**
	 * The lens, on the image in scene-linear light.
	 *
	 * @param {Node<vec4>} colorNode - the image, before the exposure
	 * @param {Node<vec4>} bloomNode - its bloom
	 * @param {Node<float>} exposureNode - the exposure that follows, to find the brightest lights
	 * @return {Node<vec4>}
	 */
	lens( colorNode, bloomNode, exposureNode ) {

		const source = convertToTexture( colorNode );
		const amount = this.amount;

		// the bloom as a texture, to read where the lens bends the image to
		const bloomTexture = bloomNode.isTextureNode === true ? bloomNode : ( bloomNode.getTextureNode !== undefined ? bloomNode.getTextureNode() : convertToTexture( bloomNode ) );

		// the brightest lights, for the streak, at a quarter of the resolution; a little blurred up and down, that the
		// streak of a large light, as wide as it, has no hard edges
		const bright = convertToTexture( Fn( () => {

			const sum = vec3( 0 ).toVar();
			const step = float( 1 ).div( screenSize.y ); // the size of this pass: one texel

			for ( const [ i, w ] of [[ - 2, 1 ], [ - 1, 4 ], [ 0, 6 ], [ 1, 4 ], [ 2, 1 ]] ) {

				const c = source.sample( screenUV.add( vec2( 0, step.mul( i ) ) ) ).rgb.mul( exposureNode ).toVar();
				const l = luminance( c );
				const over = max( l.sub( this.streakThreshold ), 0 );
				sum.addAssign( c.mul( over.div( over.div( 16 ).add( 1 ) ).div( l.max( 1e-4 ) ) ).mul( w / 16 ) ); // over the threshold, soft-limited

			}

			return vec4( sum, 1 );

		} )(), null, null, { resolutionScale: 0.25 } );

		// the streak of an anamorphic lens: the brightest lights spread along the width, blue; blurred at the same
		// quarter of the resolution, its texels next to each other
		const streak = convertToTexture( Fn( () => {

			const sum = vec3( 0 ).toVar();
			const step = float( 1 ).div( screenSize.x ); // the size of this pass: one texel

			let total = 0;

			for ( let i = - STREAK_TAPS; i <= STREAK_TAPS; i ++ ) total += Math.exp( - Math.abs( i ) / ( STREAK_TAPS / 3 ) );

			for ( let i = - STREAK_TAPS; i <= STREAK_TAPS; i ++ ) {

				const w = Math.exp( - Math.abs( i ) / ( STREAK_TAPS / 3 ) ) / total;
				sum.addAssign( bright.sample( screenUV.add( vec2( step.mul( i ), 0 ) ) ).rgb.mul( w ) );

			}

			return vec4( luminance( sum ).mul( vec3( 0.35, 0.6, 1 ) ), 1 );

		} )(), null, null, { resolutionScale: 0.25 } );

		return Fn( () => {

			const aspect = screenSize.x.div( screenSize.y );
			const d = screenUV.sub( 0.5 ).mul( vec2( aspect, 1 ) ).toVar(); // from the centre, the height being 1
			const r2 = dot( d, d ).div( aspect.mul( aspect ).add( 1 ).mul( 0.25 ) ).toVar(); // 1 at the corners

			// barrel distortion, zoomed in to fill the frame again
			const distortion = this.distortion.mul( amount );
			const bent = d.mul( r2.mul( distortion ).add( 1 ).div( distortion.add( 1 ) ) ).toVar();

			// lateral chromatic aberration: each wavelength is imaged a little larger than the next, so the colours
			// spread along the radius toward the edges; a few samples across the spectrum keep it smooth
			const spread = this.aberration.mul( amount ).mul( r2 ).toVar();
			const color = vec3( 0 ).toVar();
			const weight = vec3( 0 ).toVar();

			for ( let i = 0; i < DISPERSION_TAPS; i ++ ) {

				const t = ( i / ( DISPERSION_TAPS - 1 ) ) * 2 - 1; // blue -1 .. red 1
				const w = vec3( Math.max( t, 0 ) ** 0.7 + 0.15 * Math.max( 1 - Math.abs( t - 0.5 ), 0 ), 1 - Math.abs( t ), Math.max( - t, 0 ) ** 0.7 + 0.15 * Math.max( 1 - Math.abs( t + 0.5 ), 0 ) );
				const uv = bent.mul( spread.mul( t ).add( 1 ) ).div( vec2( aspect, 1 ) ).add( 0.5 );

				color.addAssign( source.sample( uv ).rgb.mul( w ) );
				weight.addAssign( w );

			}

			color.divAssign( weight );

			// where the middle of the spectrum is imaged: the glows of the bright lights are read there, that they
			// keep to the lights the lens has bent
			const centre = bent.div( vec2( aspect, 1 ) ).add( 0.5 ).toVar();

			// the halation of the film: light that goes through the emulsion, reflects off its back and comes back
			// red, about the bright lights
			const halation = bloomTexture.sample( centre ).rgb.mul( vec3( 1, 0.32, 0.12 ) ).mul( this.halation.mul( amount ) );

			const streaks = streak.sample( centre ).rgb.mul( this.streak.mul( amount ) ).div( exposureNode );

			return vec4( color.add( halation ).add( streaks ), 1 );

		} )();

	}

	/**
	 * The grade of the film, on the image ready for the display.
	 *
	 * @param {Node<vec4>} colorNode - after the tone mapping, 0..1
	 * @return {Node<vec4>}
	 */
	grade( colorNode ) {

		return Fn( () => {

			const original = colorNode.rgb.toVar();
			const c = clamp( original, 0, 1 ).toVar();

			// a gentle S curve
			c.assign( mix( c, c.mul( c ).mul( c.mul( - 2 ).add( 3 ) ), 0.35 ) );

			// split toning: teal in the shadows, warm, a little magenta, in the lights
			const l = luminance( c ).toVar();
			const shadows = l.oneMinus().mul( l.oneMinus() );
			const lights = smoothstep( 0.35, 1, l );
			c.addAssign( vec3( - 0.035, 0.012, 0.045 ).mul( shadows ) );
			c.addAssign( vec3( 0.05, - 0.005, - 0.02 ).mul( lights ) );
			c.addAssign( vec3( 0.025, - 0.015, 0.02 ).mul( lights.mul( l.oneMinus() ).mul( 4 ) ) ); // magenta in the upper middle

			// a little more colour, held back in the lights
			const grey = luminance( c );
			c.assign( mix( vec3( grey ), c, mix( float( 1.12 ), float( 1.02 ), lights ) ) );

			// the faded blacks of the print, a little purple; and the whites a little warm
			c.assign( mix( vec3( 0.7, 0.55, 1 ).mul( this.fade ), vec3( 1, 0.985, 0.955 ), c ) );

			// the vignette of a lens: about cos⁴ of the angle off its axis
			const aspect = screenSize.x.div( screenSize.y );
			const d = screenUV.sub( 0.5 ).mul( vec2( aspect, 1 ) );
			const r = length( d ).div( length( vec2( aspect, 1 ) ).mul( 0.5 ) ); // 1 at the corners
			const falloff = float( 1 ).div( r.mul( r ).mul( 0.6 ).add( 1 ) );
			c.mulAssign( mix( float( 1 ), falloff.mul( falloff ), this.vignette ) );

			// the grain: a new pattern each frame, most in the middle tones
			const seed = screenCoordinate.xy.add( fract( time.mul( 24 ).floor().mul( 0.6180339 ) ).mul( 1000 ) );
			const noise = hash( seed.x.add( seed.y.mul( 4093 ) ) ).add( hash( seed.x.mul( 3.1 ).add( seed.y.mul( 1597 ) ) ) ).sub( 1 );
			const midtones = abs( l.mul( 2 ).sub( 1 ) ).mul( - 0.7 ).add( 1 );
			c.addAssign( noise.mul( this.grain ).mul( midtones ) );

			return vec4( mix( original, c, this.amount ), colorNode.a );

		} )();

	}

}
