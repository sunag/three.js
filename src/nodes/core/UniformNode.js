import InputNode from './InputNode.js';
import StackTrace from '../core/StackTrace.js';
import { objectGroup } from './UniformGroupNode.js';
import { getConstNodeType } from '../tsl/TSLCore.js';
import { getValueFromParameter, getValueFromType, getMemoryLengthFromType } from './NodeUtils.js';
import { warn } from '../../utils.js';

/**
 * Class for representing a uniform. If the value is a typed array, the uniform is an array
 * stored in its own uniform buffer and its elements are accessed via `element()`.
 *
 * @augments InputNode
 */
class UniformNode extends InputNode {

	static get type() {

		return 'UniformNode';

	}

	/**
	 * Constructs a new uniform node.
	 *
	 * @param {any} value - The value of this node. Usually a JS primitive or three.js object (vector, matrix, color, texture).
	 * @param {?string} nodeType - The node type. If no explicit type is defined, the node tries to derive the type from its value.
	 */
	constructor( value, nodeType = null ) {

		super( value, nodeType );

		/**
		 * This flag can be used for type testing.
		 *
		 * @type {boolean}
		 * @readonly
		 * @default true
		 */
		this.isUniformNode = true;

		/**
		 * The name or label of the uniform.
		 *
		 * @type {string}
		 * @default ''
		 */
		this.name = '';

		/**
		 * The uniform group of this uniform. By default, uniforms are
		 * managed per object but they might belong to a shared group
		 * which is updated per frame or render call.
		 *
		 * @type {UniformGroupNode}
		 */
		this.groupNode = objectGroup;

		/**
		 * An array of update ranges, used if the uniform is an array.
		 *
		 * @type {Array<{start: number, count: number}>}
		 */
		this.updateRanges = [];

	}

	/**
	 * Adds a range of data in the array to be updated on the GPU.
	 *
	 * @param {number} start - Position at which to start update.
	 * @param {number} count - The number of components to update.
	 */
	addUpdateRange( start, count ) {

		this.updateRanges.push( { start, count } );

	}

	/**
	 * Clears the update ranges.
	 */
	clearUpdateRanges() {

		this.updateRanges.length = 0;

	}

	/**
	 * Sets the {@link UniformNode#name} property.
	 *
	 * @param {string} name - The name of the uniform.
	 * @return {UniformNode} A reference to this node.
	 */
	setName( name ) {

		this.name = name;

		return this;

	}

	/**
	 * Sets the {@link UniformNode#name} property.
	 *
	 * @deprecated
	 * @param {string} name - The name of the uniform.
	 * @return {UniformNode} A reference to this node.
	 */
	label( name ) {

		warn( 'TSL: "label()" has been deprecated. Use "setName()" instead.', new StackTrace() ); // @deprecated r179

		return this.setName( name );

	}

	/**
	 * Sets the {@link UniformNode#groupNode} property.
	 *
	 * @param {UniformGroupNode} group - The uniform group.
	 * @return {UniformNode} A reference to this node.
	 */
	setGroup( group ) {

		this.groupNode = group;

		return this;

	}

	/**
	 * Returns the {@link UniformNode#groupNode}.
	 *
	 * @return {UniformGroupNode} The uniform group.
	 */
	getGroup() {

		return this.groupNode;

	}

	/**
	 * By default, this method returns the result of {@link Node#getHash} but derived
	 * classes might overwrite this method with a different implementation.
	 *
	 * @param {NodeBuilder} builder - The current node builder.
	 * @return {number|string} The uniform hash.
	 */
	getUniformHash( builder ) {

		return this.getHash( builder );

	}

	/**
	 * Uniform nodes with the same hash share a single uniform. This method returns the node
	 * the shared uniform refers to which is the first node registered for the hash.
	 *
	 * @param {NodeBuilder} builder - The current node builder.
	 * @return {UniformNode} The node the shared uniform refers to.
	 */
	getSharedNode( builder ) {

		const hash = this.getUniformHash( builder );

		let sharedNode = builder.getNodeFromHash( hash );

		if ( sharedNode === undefined ) {

			builder.setHashNode( this, hash );

			sharedNode = this;

		}

		return sharedNode;

	}

	onUpdate( callback, updateType ) {

		callback = callback.bind( this );

		return super.onUpdate( ( frame ) => {

			const value = callback( frame, this );

			if ( value !== undefined ) {

				this.value = value;

			}

	 	}, updateType );

	}

	/**
	 * Returns the element count if the uniform is an array, `0` otherwise.
	 *
	 * @param {NodeBuilder} builder - The current node builder.
	 * @return {number} The element count.
	 */
	getArrayLength( builder ) {

		if ( ArrayBuffer.isView( this.value ) === false ) return 0;

		const stride = Math.ceil( getMemoryLengthFromType( this.getNodeType( builder ) ) / 4 ) * 4;

		return this.value.length / stride;

	}

	getElementType( builder ) {

		if ( ArrayBuffer.isView( this.value ) ) return this.getNodeType( builder );

		return super.getElementType( builder );

	}

	getInputType( builder ) {

		if ( ArrayBuffer.isView( this.value ) ) return 'buffer';

		let type = super.getInputType( builder );

		if ( type === 'bool' ) {

			type = 'uint';

		}

		return type;

	}

	generate( builder, output ) {

		const type = this.getNodeType( builder );

		const sharedNode = this.getSharedNode( builder );
		const sharedNodeType = sharedNode.getInputType( builder );

		const nodeUniform = builder.getUniformFromNode( sharedNode, sharedNodeType, builder.shaderStage, this.name || builder.context.nodeName );
		const uniformName = builder.getPropertyName( nodeUniform );

		if ( builder.context.nodeName !== undefined ) delete builder.context.nodeName;

		//

		let snippet = uniformName;

		if ( type === 'bool' ) {

			// cache to variable

			const nodeData = builder.getDataFromNode( this );

			let propertyName = nodeData.propertyName;

			if ( propertyName === undefined ) {

				const nodeVar = builder.getVarFromNode( this, null, 'bool' );
				propertyName = builder.getPropertyName( nodeVar );

				nodeData.propertyName = propertyName;

				snippet = builder.format( uniformName, sharedNodeType, type );

				builder.addLineFlowCode( `${ propertyName } = ${ snippet }`, this );

			}

			snippet = propertyName;

		}

		return builder.format( snippet, type, output );

	}

}

export default UniformNode;

/**
 * TSL function for creating a uniform node.
 *
 * Typed arrays create a uniform array which is accessed via `element()`. The data is used
 * as is, so it must follow the uniform buffer layout (16-byte stride per element).
 * ```js
 * const matrices = uniform( new Float32Array( 16 * count ), 'mat4' );
 * const matrix = matrices.element( index );
 * ```
 *
 * @tsl
 * @function
 * @param {any|string|TypedArray} value - The value of this uniform or your type. Usually a JS primitive, three.js object (vector, matrix, color, texture) or a typed array.
 * @param {string} [type] - The node type. If no explicit type is defined, the node tries to derive the type from its value.
 * @return {UniformNode}
 */
export const uniform = ( value, type ) => {

	if ( ArrayBuffer.isView( value ) ) {

		return new UniformNode( value, type || ( value instanceof Int32Array ? 'ivec4' : ( value instanceof Uint32Array ? 'uvec4' : 'vec4' ) ) );

	}

	const nodeType = getConstNodeType( type || value );

	if ( nodeType === value ) {

		// if the value is a type but no having a value

		value = getValueFromType( nodeType );

	}

	value = getValueFromParameter( value );

	return new UniformNode( value, nodeType );

};

/**
 * TSL function for creating a uniform array from a typed array.
 *
 * @tsl
 * @function
 * @deprecated
 * @param {TypedArray} value - Array-like buffer data.
 * @param {string} type - The data type of a buffer element.
 * @return {UniformNode}
 */
export function buffer( value, type ) {

	warn( 'TSL: "buffer()" has been deprecated. Use "uniform()" with a typed array instead.' ); // @deprecated r188

	return new UniformNode( value, type );

}
