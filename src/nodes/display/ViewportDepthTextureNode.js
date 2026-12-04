import ViewportTextureNode from './ViewportTextureNode.js';
import { nodeProxy } from '../tsl/TSLBase.js';
import { screenUV } from './ScreenNode.js';

import { DepthTexture } from '../../textures/DepthTexture.js';
import { DepthFormat, DepthStencilFormat, FloatType, UnsignedInt248Type, UnsignedIntType } from '../../constants.js';

let _sharedDepthbuffer = null;

/**
 * Represents the depth of the current viewport as a texture. This module
 * can be used in combination with viewport texture to achieve effects
 * that require depth evaluation.
 *
 * @augments ViewportTextureNode
 */
class ViewportDepthTextureNode extends ViewportTextureNode {

	static get type() {

		return 'ViewportDepthTextureNode';

	}

	/**
	 * Constructs a new viewport depth texture node.
	 *
	 * @param {Node} [uvNode=screenUV] - The uv node.
	 * @param {?Node} [levelNode=null] - The level node.
	 * @param {?DepthTexture} [depthTexture=null] - A depth texture. If not provided, uses a shared depth texture.
	 */
	constructor( uvNode = screenUV, levelNode = null, depthTexture = null ) {

		if ( depthTexture === null ) {

			if ( _sharedDepthbuffer === null ) {

				_sharedDepthbuffer = new DepthTexture();

			}

			depthTexture = _sharedDepthbuffer;

		}

		super( uvNode, levelNode, depthTexture );

	}

	updateBefore( frame ) {

		// the copy needs the format of the depth buffer it is taken from: a render target's
		// depth texture, or the default one ( 32-bit float with a reversed depth buffer )

		const renderer = frame.renderer;
		const renderTarget = renderer.getRenderTarget();
		const source = renderTarget !== null ? renderTarget.depthTexture : null;

		let type, format;

		if ( source !== null ) {

			type = source.type;
			format = source.format;

		} else {

			const reversed = renderer.reversedDepthBuffer === true;
			const stencil = renderTarget !== null ? renderTarget.stencilBuffer : renderer.stencil;

			format = stencil ? DepthStencilFormat : DepthFormat;
			type = reversed ? FloatType : ( stencil ? UnsignedInt248Type : UnsignedIntType );

		}

		const framebufferTexture = this.getTextureForReference( renderTarget !== null ? renderTarget : renderer.getCanvasTarget() );

		if ( framebufferTexture.type !== type || framebufferTexture.format !== format ) {

			framebufferTexture.type = type;
			framebufferTexture.format = format;
			framebufferTexture.needsUpdate = true;

		}

		return super.updateBefore( frame );

	}

}

export default ViewportDepthTextureNode;

/**
 * TSL function for a viewport depth texture node.
 *
 * @tsl
 * @function
 * @param {?Node} [uvNode=screenUV] - The uv node.
 * @param {?Node} [levelNode=null] - The level node.
 * @param {?DepthTexture} [depthTexture=null] - A depth texture. If not provided, a depth texture is created automatically.
 * @returns {ViewportDepthTextureNode}
 */
export const viewportDepthTexture = /*@__PURE__*/ nodeProxy( ViewportDepthTextureNode ).setParameterLength( 0, 3 );
