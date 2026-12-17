# WebGPURenderer: Clear attribute update ranges after the initial upload.

**Description**

When an attribute is rendered for the first time, `Attributes.update()` creates its GPU buffer and uploads the whole array, but the update ranges added until then stay in `updateRanges`. The next update uploads them again, together with the new range.

Code that reports every write with `addUpdateRange()`, also before the first render, pays for a second upload of everything it wrote. A pool of instances filled in chunks is one example:

```js
const mesh = new THREE.InstancedMesh( geometry, material, 100000 );

for ( let start = 0; start < mesh.count; start += 1000 ) {

	// setMatrixAt() for the instances of the chunk

	mesh.instanceMatrix.addUpdateRange( start * 16, 1000 * 16 );
	mesh.instanceMatrix.needsUpdate = true;

}

renderer.render( scene, camera ); // creates the buffer, uploads the 6.4 MB of the array

mesh.setMatrixAt( 0, matrix );
mesh.instanceMatrix.addUpdateRange( 0, 16 );
mesh.instanceMatrix.needsUpdate = true;

renderer.render( scene, camera ); // uploads the 6.4 MB again instead of 64 bytes
```

Bytes uploaded to the buffer of `instanceMatrix`, same on the WebGPU backend and the WebGL fallback:

| | dev | PR |
|---|---|---|
| first render | 6,400,000 | 6,400,000 |
| first update of one instance | 6,400,000 | 64 |
| second update of one instance | 64 | 64 |

This PR clears the update ranges when the buffer is created. The change is in the `Attributes` module shared by both backends.
