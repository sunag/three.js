# Builds _scratch/drive.html and examples/drive.html: the tropical island example with a car to drive
# ( Car.js ), its shadow, its ruts in the sand and its wake in the sea ( Trails.js ).
# Run again after the example changes: python examples/_scratch/make_drive.py
import os

here = os.path.dirname( os.path.abspath( __file__ ) )
s = open( os.path.join( here, '..', 'webgpu_tropical_island.html' ), encoding='utf-8' ).read()


def rep( a, b ):
	global s
	assert s.count( a ) == 1, a[ :100 ]
	s = s.replace( a, b )


# paths, one folder down
s = s.replace( '"../build/', '"../../build/' ).replace( '"three/addons/": "./jsm/"', '"three/addons/": "../jsm/"' ).replace( 'href="example.css"', 'href="../example.css"' )
s = s.replace( "'textures/", "'../textures/" )

rep( "			import { OceanMesh } from 'three/addons/objects/OceanMesh.js';\n", "			import { OceanMesh } from 'three/addons/objects/OceanMesh.js';\n			import { Car, CarLamps } from './Car.js';\n			import { Trails } from './Trails.js';\n			import { Spray } from './Spray.js';\n			import { ClusteredLighting } from 'three/addons/lighting/ClusteredLighting.js';\n" )

rep( "			let camera, scene, renderer, renderPipeline, controls, timer;\n", "			let camera, scene, renderer, renderPipeline, controls, timer;\n			let car = null, trails = null, spray = null;\n" )

rep( "Click to look around, WASD to move,", "<b>C to get in or out of the car</b>: W/S drive and brake, A/D steer, Space handbrake, R to set it upright, P to drive by itself ( sand to sea and back ), drag to orbit the camera, wheel to zoom.<br/>Click to look around, WASD to move," )

# the shadow of the car, a shadow map about it
rep( "				renderer.inspector = new Inspector();\n", "				renderer.inspector = new Inspector();\n				renderer.shadowMap.enabled = true;\n				renderer.shadowMap.type = THREE.PCFShadowMap;\n				renderer.lighting = new ClusteredLighting(); // the lamps of the car: point and spot lights, in clusters\n" )

# the ruts and the wake: made before the sand and the sea, that read them
rep( "				ocean.screenSpaceReflections.value = 1;\n", "				ocean.screenSpaceReflections.value = 1;\n\n				trails = new Trails( renderer );\n				ocean.foamNode = ( xz ) => trails.wakeAt( xz );\n" )

rep( "				const normal = normalize( slopeAt.sub( vec3( relief.x, 0, relief.y ) ) );\n", """				// the ruts of the car ( Trails ): the swash fills them in within seconds, the sea in a minute
				const ruts = trails.tracksAt( xz ).toVar();
				const age = trails.time.sub( ruts.y );
				const kept = mix( float( 1 ), mix( exp( age.div( - 60 ) ), exp( age.div( - 6 ) ), smoothstep( - 0.5, - 0.2, h ) ), smoothstep( 0.6, 0.9, swashed ) ).toVar();
				const normal = normalize( slopeAt.sub( vec3( relief.x.add( ruts.z.mul( kept ) ), 0, relief.y.add( ruts.w.mul( kept ) ) ) ) );
""" )
rep( "					return mix( color, wet, wetness );\n", "					return mix( color, wet, wetness ).mul( ruts.x.mul( kept ).min( 0 ).mul( 4 ).add( 1 ) ); // packed down, a little darker\n" )

rep( "				scene.add( terrain );\n", """				scene.add( terrain );
				terrain.traverse( ( o ) => o.receiveShadow = true );

				// the water and the sand the car throws up
				const lamps = new CarLamps(); // the light of the lamps of the car on the spray and the dust
				spray = new Spray( renderer, {
					sunColor: lightColor,
					sunDirection: lightDirectionUniform,
					skyIrradiance: clouds.skyColor( vec3( 0, 1, 0 ), false, float( Math.PI / 2 ) ).mul( Math.PI ),
					shadow: ( position ) => clouds.shadowNode( position ),
					lamps: ( position, toEye, phase ) => lamps.irradianceAt( position, toEye, phase )
				}, { puffs: new URLSearchParams( location.search ).get( 'puffs' ) || 'soft' } ); // ?puffs=billows: the puffs of before
				scene.add( spray.object );

				// the car ( C gets in and out )
				Car.create( renderer, scene, { heightmap, resolution: HEIGHTMAP_SIZE, size: TERRAIN_SIZE, outside: BANK_DEPTH }, { light: sunLight, lightDirection, trails, lightScale: () => 1 / luminanceScale.value, spray, lamps, ocean } ).then( ( c ) => {

					car = c;
					console.log( 'car ready' );
					if ( ! new URLSearchParams( location.search ).has( 'fly' ) ) car.toggle( camera ); // starts in the car ( ?fly to start out of it )
					const look = new URLSearchParams( location.search ).get( 'look' ); // for tests: x,y,z of the camera, around the car
					if ( look ) { const c = look.split( ',' ).map( Number ); controls.enabled = false; car.lookFrom = new THREE.Vector3( ...c ); }
					if ( new URLSearchParams( location.search ).has( 'log' ) ) setInterval( () => { const u = new THREE.Vector3( 0, 1, 0 ).applyQuaternion( car.quaternion ); console.log( 'car', ( car.speed * 3.6 ).toFixed( 1 ), 'km/h', car.position.toArray().map( ( v ) => v.toFixed( 1 ) ).join( ',' ), 'up', u.y.toFixed( 3 ), 'loads', car.wheels.map( ( w ) => ( w.load / 1000 ).toFixed( 1 ) ).join( ',' ) ); }, 1000 );
					const held = new URLSearchParams( location.search ).get( 'keys' ); // for tests
					if ( held ) setTimeout( () => held.split( ',' ).forEach( ( k ) => keys.add( k ) ), 1000 );
					const q = new URLSearchParams( location.search ); // for tests: the time of day, the place and heading of the car
					if ( q.has( 'time' ) ) { parameters.time = Number( q.get( 'time' ) ); updateSun(); }
					if ( q.has( 'ssao' ) || q.has( 'ssgi' ) ) { screenSpace.ssao = q.has( 'ssao' ); screenSpace.ssgi = q.has( 'ssgi' ); updateScreenSpace(); }
					if ( q.has( 'freeze' ) ) setTimeout( () => renderer.setAnimationLoop( null ), 1000 + Number( q.get( 'freeze' ) ) * 1000 ); // for tests: stops that long after the keys
					if ( q.has( 'aoview' ) ) { renderPipeline.outputNode = vec4( vec3( aoPass.getTextureNode().sample( screenUV ).r ), 1 ); renderPipeline.outputColorTransform = false; renderPipeline.needsUpdate = true; }
					if ( q.has( 'giview' ) ) { renderPipeline.outputNode = vec4( giPass.getGINode().rgb, 1 ); renderPipeline.outputColorTransform = false; renderPipeline.needsUpdate = true; }
					if ( q.has( 'blur' ) ) ocean.refractionBlur.value = Number( q.get( 'blur' ) );
					if ( q.has( 'js' ) ) eval( q.get( 'js' ) ); // for tests
					if ( q.has( 'at' ) ) { const a = q.get( 'at' ).split( ',' ).map( Number ); car.place( new THREE.Vector3( a[ 0 ], 0, a[ 1 ] ), a[ 2 ] || 0 ); }
					if ( q.has( 'auto' ) ) setTimeout( () => car.setAutopilot( true ), 500 ); // for tests: drives by itself

					const folderCar = gui.addFolder( 'Car' );
					folderCar.add( { get autopilot() { return car.autopilot !== null; }, set autopilot( on ) { if ( on && car.driving === false ) car.toggle( camera ); car.setAutopilot( on ); } }, 'autopilot' ).name( 'drive by itself (P)' ).listen();
					folderCar.add( car, 'autopilotSpeed', 2, 25, 0.5 ).name( 'autopilot speed (m/s)' );

				} );
				window.addEventListener( 'keydown', ( event ) => {

					if ( event.code === 'KeyP' && car !== null ) {

						if ( car.driving === false ) car.toggle( camera );
						car.setAutopilot( car.autopilot === null );
						controls.unlock();

					}

					if ( event.code === 'KeyC' && car !== null ) {

						car.toggle( camera );
						if ( car.driving ) controls.unlock(); // in the car the mouse is free: it orbits the camera

					}

				} );

				// in the car, drag to orbit the camera about it, and the wheel to bring it nearer or further
				let dragging = false;
				renderer.domElement.addEventListener( 'pointerdown', () => dragging = true );
				window.addEventListener( 'pointerup', () => dragging = false );
				window.addEventListener( 'pointermove', ( event ) => {

					if ( dragging && car !== null && car.driving ) car.orbit( event.movementX, event.movementY );

				} );
				renderer.domElement.addEventListener( 'wheel', ( event ) => {

					if ( car !== null && car.driving ) car.zoom( event.deltaY );

				}, { passive: true } );
""" )

# the puffs of dust and mist in a pass of their own at half the resolution, over the scene before its shafts
rep( "				const scenePassColor = convertToTexture( sceneColor.add( vec4( shafts.rgb, 0 ) ) );\n", """				const PARTICLE_SCALE = new URLSearchParams( location.search ).has( 'pscale' ) ? Number( new URLSearchParams( location.search ).get( 'pscale' ) ) : 0.5; // for tests
				spray.sceneDepth.value = scenePass.getTexture( 'depth' );
				spray.particleScene.fogNode = scene.fogNode;
				const particlePass = pass( spray.particleScene, camera );
				particlePass.setResolutionScale( PARTICLE_SCALE );
				const particleScale = uniform( PARTICLE_SCALE ); // for the composite
				const drawParticles = particlePass.updateBefore.bind( particlePass );
				const clearColor = new THREE.Color();
				particlePass.updateBefore = ( frame ) => { // on nothing: clear to transparent

					renderer.getClearColor( clearColor );
					const clearAlpha = renderer.getClearAlpha();
					renderer.setClearColor( 0x000000, 0 );
					drawParticles( frame );
					renderer.setClearColor( clearColor, clearAlpha );

				};
				const withParticles = spray.composite( sceneColor, particlePass.getTextureNode(), scenePass.getTextureNode( 'depth' ), particleScale );
				const scenePassColor = convertToTexture( withParticles.add( vec4( shafts.rgb, 0 ) ) );
""" )

# the look of film of the eighties and nineties ( Retro.js ): a lens in scene-linear light, then a grade after the
# tone mapping
rep( "			import { bloom } from 'three/addons/tsl/display/BloomNode.js';\n", "			import { bloom } from 'three/addons/tsl/display/BloomNode.js';\n			import { Retro } from './Retro.js';\n" )
rep( "				const graded = saturation( scenePassColor.add( bloomPass ), GRADE_SATURATION );\n", "				const retro = new Retro();\n				if ( new URLSearchParams( location.search ).has( 'noretro' ) ) retro.amount.value = 0; // for tests\n				const graded = saturation( retro.lens( scenePassColor.add( bloomPass ), bloomPass, exposure ), GRADE_SATURATION );\n" )
rep( "				renderPipeline.outputNode = colorGrading( nightVision( graded ).mul( vec4( vec3( exposure ), 1 ) ) );\n", "				renderPipeline.outputNode = retro.grade( colorGrading( nightVision( graded ).mul( vec4( vec3( exposure ), 1 ) ) ) );\n" )
rep( "				const folderBloom = gui.addFolder( 'Bloom' );\n", """				const folderFilm = gui.addFolder( 'Film look' );
				folderFilm.add( { on: retro.amount.value > 0 }, 'on' ).name( 'enabled' ).onChange( ( value ) => retro.amount.value = value ? 1 : 0 );
				folderFilm.add( retro.aberration, 'value', 0, 0.03, 0.0005 ).name( 'chromatic aberration' );
				folderFilm.add( retro.distortion, 'value', 0, 0.15, 0.005 ).name( 'distortion' );
				folderFilm.add( retro.halation, 'value', 0, 1, 0.01 ).name( 'halation' );
				folderFilm.add( retro.streak, 'value', 0, 2, 0.01 ).name( 'anamorphic streak' );
				folderFilm.add( retro.vignette, 'value', 0, 1, 0.01 ).name( 'vignette' );
				folderFilm.add( retro.fade, 'value', 0, 0.1, 0.001 ).name( 'faded blacks' );
				folderFilm.add( retro.grain, 'value', 0, 0.1, 0.001 ).name( 'grain' );

				const folderSpray = gui.addFolder( 'Spray and dust' );
				folderSpray.add( spray.amount, 'dust', 0, 4, 0.05 ).name( 'dust amount' );
				folderSpray.add( spray.dust.density, 'value', 0, 2, 0.01 ).name( 'dust density' );
				folderSpray.add( spray.dust.rise, 'value', - 2, 3, 0.05 ).name( 'dust rise' );
				folderSpray.add( spray.dust.turbulence, 'value', 0, 4, 0.05 ).name( 'dust turbulence' );
				folderSpray.add( spray.dust.spread, 'value', 0, 3, 0.05 ).name( 'dust spread' );
				folderSpray.add( spray.dust.scale, 'value', 0.3, 3, 0.05 ).name( 'dust puff size' );
				folderSpray.add( spray.shadowing, 'value', 0, 1, 0.01 ).name( 'self shadowing' );
				folderSpray.add( spray.lightDepth, 'value', 0, 1, 0.01 ).name( 'light depth (less: more light through)' );
				folderSpray.add( spray.viewDepth, 'value', 0, 1, 0.01 ).name( 'view depth (less: more see-through)' );
				folderSpray.add( spray.softness, 'value', 0, 1, 0.01 ).name( 'puff edge softness' );
				folderSpray.add( spray.amount, 'sand', 0, 4, 0.05 ).name( 'sand grains amount' );
				folderSpray.add( spray.amount, 'water', 0, 4, 0.05 ).name( 'water amount' );
				folderSpray.add( spray.droplets.scale, 'value', 0.3, 4, 0.05 ).name( 'droplet size' );
				folderSpray.add( spray.sheets.scale, 'value', 0.3, 4, 0.05 ).name( 'spray sheet size' );
				folderSpray.add( spray.mist.density, 'value', 0, 6, 0.05 ).name( 'mist density' );
				folderSpray.add( { scale: PARTICLE_SCALE }, 'scale', { full: 1, half: 0.5, quarter: 0.25 } ).name( 'smoke resolution' ).onChange( ( v ) => {

					particlePass.setResolutionScale( v );
					particleScale.value = v;

				} );
				folderSpray.close();

				// the life of each kind of particle, and its opacity over it
				const folderLife = gui.addFolder( 'Particle life and opacity' );
				const lifeOf = ( name, system, longest ) => {

					const f = folderLife.addFolder( name );
					f.add( system.life.value, 'x', 0.05, longest, 0.05 ).name( 'life shortest (s)' );
					f.add( system.life.value, 'y', 0.05, longest, 0.05 ).name( 'life longest (s)' );
					f.add( system.opacityStart, 'value', 0, 1, 0.01 ).name( 'opacity at start' );
					f.add( system.opacityPeak, 'value', 0, 1, 0.01 ).name( 'opacity at peak' );
					f.add( system.opacityEnd, 'value', 0, 1, 0.01 ).name( 'opacity at end' );
					f.add( system.fadeIn, 'value', 0.01, 1, 0.01 ).name( 'fade in until (of life)' );
					f.add( system.fadeInCurve, 'value', 0.3, 5, 0.05 ).name( 'fade in curve' );
					f.add( system.fadeOut, 'value', 0, 1, 0.01 ).name( 'fade out from (of life)' );
					f.close();

				};
				lifeOf( 'dust', spray.dust, 12 );
				lifeOf( 'mist', spray.mist, 6 );
				lifeOf( 'water droplets', spray.droplets, 4 );
				lifeOf( 'water sheets', spray.sheets, 4 );
				lifeOf( 'sand grains', spray.grains, 4 );
				lifeOf( 'sand sheets', spray.sandSheets, 4 );
				folderLife.close();

				const folderBloom = gui.addFolder( 'Bloom' );
""" )

# in the car the mouse stays free, to orbit the camera: the click locks it only out of the car
rep( "				renderer.domElement.addEventListener( 'click', () => controls.lock() );\n", "				renderer.domElement.addEventListener( 'click', () => {\n\n					if ( car === null || car.driving === false ) controls.lock();\n\n				} );\n" )

# L logs the view, as a link that brings it back: the car, the camera, the hour, the weather and the settings
rep( "			function render() {\n", """			// for tests: ?cam=x,y,z,qx,qy,qz,qw holds the camera there, as L logs it
			const fixedView = new URLSearchParams( location.search ).has( 'cam' ) ? new URLSearchParams( location.search ).get( 'cam' ).split( ',' ).map( Number ) : null;
			const fixedFov = new URLSearchParams( location.search ).has( 'fov' ) ? Number( new URLSearchParams( location.search ).get( 'fov' ) ) : null;

			function logView() {

				const f = ( v, n = 2 ) => v.toFixed( n );
				const q = new URLSearchParams();

				if ( car !== null ) {

					const forward = new THREE.Vector3( 0, 0, 1 ).applyQuaternion( car.quaternion );
					q.set( 'at', [ f( car.position.x ), f( car.position.z ), f( Math.atan2( forward.x, forward.z ), 3 ) ].join( ',' ) );
					if ( car.driving === false ) q.set( 'fly', '' );

				}

				q.set( 'time', f( parameters.time ) );
				if ( parameters.weather !== 'clear' ) q.set( 'weather', parameters.weather );
				q.set( 'cam', [ ...camera.position.toArray().map( ( v ) => f( v, 3 ) ), ...camera.quaternion.toArray().map( ( v ) => f( v, 5 ) ) ].join( ',' ) );
				q.set( 'fov', f( camera.fov, 1 ) );
				if ( window.viewSettings.retro.amount.value === 0 ) q.set( 'noretro', '' );
				if ( window.viewSettings.particleScale.value !== 0.5 ) q.set( 'pscale', window.viewSettings.particleScale.value );

				const url = location.origin + location.pathname + '?' + [ ...q ].map( ( [ k, v ] ) => v === '' ? k : `${ k }=${ v }` ).join( '&' ); // plain, the commas kept
				const size = new THREE.Vector2();
				renderer.getDrawingBufferSize( size );
				const notes = [
					`window ${ innerWidth }x${ innerHeight } @${ devicePixelRatio } ( ${ size.x }x${ size.y } )`,
					`film look ${ window.viewSettings.retro.amount.value > 0 ? 'on' : 'off' }`,
					`smoke resolution ${ window.viewSettings.particleScale.value }`,
					car !== null ? `car ${ f( car.speed * 3.6, 1 ) } km/h${ car.driving ? '' : ', out of it' }${ car.autopilot !== null ? ', autopilot' : '' }` : 'no car'
				];

				console.log( `view: ${ url }\\n  ${ notes.join( ' | ' ) }` );
				navigator.clipboard?.writeText( `${ url }\\n${ notes.join( ' | ' ) }` ).catch( () => {} );

			}

			function render() {
""" )
rep( "				if ( new URLSearchParams( location.search ).has( 'noretro' ) ) retro.amount.value = 0; // for tests\n", "				if ( new URLSearchParams( location.search ).has( 'noretro' ) ) retro.amount.value = 0; // for tests\n				window.viewSettings = { retro, particleScale }; // for logView()\n" )
rep( "					if ( q.has( 'auto' ) ) setTimeout( () => car.setAutopilot( true ), 500 ); // for tests: drives by itself\n", "					if ( q.has( 'auto' ) ) setTimeout( () => car.setAutopilot( true ), 500 ); // for tests: drives by itself\n					if ( q.has( 'weather' ) ) { parameters.weather = q.get( 'weather' ); setWeather( parameters.weather ); }\n" )
rep( "					if ( event.code === 'KeyP' && car !== null ) {\n", "					if ( event.code === 'KeyL' ) logView();\n\n					if ( event.code === 'KeyP' && car !== null ) {\n" )
rep( "P to drive by itself ( sand to sea and back ),", "P to drive by itself ( sand to sea and back ), L to log the view,", )

rep( "				fly( delta );\n", "				if ( car !== null ) car.update( delta, keys, camera );\n				if ( car === null || car.driving === false ) fly( delta );\n				if ( fixedView !== null && ! ( movie !== null && movie.playing ) ) { camera.position.fromArray( fixedView ); camera.quaternion.fromArray( fixedView, 3 ); } // ?cam ( the movie has its own )\n				if ( fixedFov !== null && camera.fov !== fixedFov ) { camera.fov = fixedFov; camera.updateProjectionMatrix(); } // ?fov\n" )

# the movie ( Movie.js ): a take to play again and again, M or ?movie ( ?movie=loop to repeat it )
rep( "			import { Retro } from './Retro.js';\n", "			import { Retro } from './Retro.js';\n			import { Movie } from './Movie.js';\n" )
rep( "			let car = null, trails = null, spray = null;\n", """			let car = null, trails = null, spray = null;
			let movie = null, moonLag = null, weatherTransition = 8, cloudTime = 1;
			const _moonTurn = new THREE.Matrix3(); // about the pole, by the hours the moon is behind the sun
""" )

# the environment into the same target: a new one each time stalls the frame, as the hour changes on and on
rep( """				if ( environment !== undefined ) environment.dispose();

				environment = pmremGenerator.fromScene( clouds.getEnvironmentScene() );
""", """				// into the same target: a new one each time would stall the frame, as the hour changes on and on
				environment = pmremGenerator.fromScene( clouds.getEnvironmentScene(), 0, 0.1, 100, { renderTarget: environment || null } );
""" )

# the weather toward a preset or any weather, over any time
rep( """			function setWeather( name ) {

				weatherFrom = { ...weather };
				weatherTo = WEATHER[ name ];
				weatherProgress = 0;
""", """			function setWeather( name, seconds = WEATHER_TRANSITION ) {

				weatherFrom = { ...weather };
				weatherTo = typeof name === 'string' ? WEATHER[ name ] : name;
				weatherTransition = seconds;
				weatherProgress = 0;
""" )
rep( "weatherProgress + delta / WEATHER_TRANSITION", "weatherProgress + delta / weatherTransition" )

# the moon on the path of the sun, for the movie
rep( "				atmosphere.moonDirection.value.copy( ecliptic( SUN_LONGITUDE + parameters.moonAge / SYNODIC_MONTH * Math.PI * 2, _vector ).applyMatrix3( toScene ) );\n",
	"				atmosphere.moonDirection.value.copy( ecliptic( SUN_LONGITUDE + parameters.moonAge / SYNODIC_MONTH * Math.PI * 2, _vector ).applyMatrix3( toScene ) );\n				if ( moonLag !== null ) atmosphere.moonDirection.value.copy( ecliptic( SUN_LONGITUDE, _vector ).applyMatrix3( _moonTurn.makeRotation( moonLag / 24 * Math.PI * 2 ) ).applyMatrix3( toScene ) ); // the movie: where the sun is, hours on\n" )


rep( "					folderCar.add( car, 'autopilotSpeed', 2, 25, 0.5 ).name( 'autopilot speed (m/s)' );\n", """					folderCar.add( car, 'autopilotSpeed', 2, 25, 0.5 ).name( 'autopilot speed (m/s)' );

					movie = new Movie( {
						car, camera,
						presets: WEATHER,
						getTime: () => parameters.time,
						setTime: ( hour ) => {

							parameters.time = hour;
							updateSun();

						},
						setWeather,
						setCloudTime: ( scale ) => cloudTime = scale,
						setMoonLag: ( hours ) => {

							moonLag = hours;
							updateSun();

						}
					} );

					const folderMovie = gui.addFolder( 'Movie' );
					folderMovie.add( { play: () => movie.toggle() }, 'play' ).name( 'play / stop (M)' );
					folderMovie.add( movie, 'loop' ).name( 'repeat' );
					folderMovie.add( movie, 'clock' ).name( 'take, hour' ).listen();
					folderMovie.add( movie.scene.lapse, 'hoursPerSecond', 0.05, 2, 0.05 ).name( 'time lapse (h/s)' );
					folderMovie.add( movie.scene, 'moonLag', 10, 14, 0.1 ).name( 'moon behind the sun (h)' ).onChange( ( hours ) => movie.playing && movie.api.setMoonLag( hours ) );
					if ( q.has( 'movie' ) ) setTimeout( () => {

						movie.loop = q.get( 'movie' ) === 'loop';
						movie.play();

					}, 500 );
""" )

rep( "					if ( event.code === 'KeyL' ) logView();\n", "					if ( event.code === 'KeyL' ) logView();\n\n					if ( event.code === 'KeyM' && movie !== null ) movie.toggle();\n" )
rep( "L to log the view,", "L to log the view, M to play the movie," )

rep( "				if ( car !== null ) car.update( delta, keys, camera );\n", "				if ( movie !== null ) movie.update( delta );\n				if ( car !== null ) car.update( delta, movie !== null && movie.playing ? movie.keys : keys, camera );\n" )
rep( "camera.updateProjectionMatrix(); } // ?fov\n", "camera.updateProjectionMatrix(); } // ?fov\n				if ( movie !== null ) movie.applyCamera( camera );\n" )

rep( "\t\t\t\tclouds.update( renderer, camera, delta );\n", "\t\t\t\tclouds.update( renderer, camera, delta * cloudTime ); // faster in the time lapse of the movie\n" )

# the car carries the sun light with it, its shadow around it ( Car._update ): the sun moves it from there, not to the origin
rep( "\t\t\t\tsunLight.position.copy( lightDirection );\n", "\t\t\t\tsunLight.position.copy( lightDirection );\n\t\t\t\tif ( car !== null ) sunLight.position.multiplyScalar( 40 ).add( sunLight.target.position ); // the car carries the light with it\n" )

open( os.path.join( here, 'drive.html' ), 'w', encoding='utf-8' ).write( s )
print( '_scratch/drive.html' )

# the same page in examples/, beside the example: only the imports of the car differ
s = s.replace( '"../../build/', '"../build/' ).replace( '"three/addons/": "../jsm/"', '"three/addons/": "./jsm/"' ).replace( 'href="../example.css"', 'href="example.css"' )
s = s.replace( "'../textures/", "'textures/" )
s = s.replace( "import { Car, CarLamps } from './Car.js';", "import { Car, CarLamps } from './_scratch/Car.js';" ).replace( "import { Trails } from './Trails.js';", "import { Trails } from './_scratch/Trails.js';" ).replace( "import { Spray } from './Spray.js';", "import { Spray } from './_scratch/Spray.js';" ).replace( "import { Retro } from './Retro.js';", "import { Retro } from './_scratch/Retro.js';" ).replace( "import { Movie } from './Movie.js';", "import { Movie } from './_scratch/Movie.js';" )
open( os.path.join( here, '..', 'drive.html' ), 'w', encoding='utf-8' ).write( s )
print( 'drive.html' )
