import {
	GLSL3,
	UniformsGroup,
	Compatibility,
	Color,
	UniformsLib,
	UniformsUtils,
	PMREMGenerator,
} from 'three';
import {
	context,
	cubeTexture,
	reference,
	texture,
	fog,
	rangeFogFactor,
	densityFogFactor,
	workingToColorSpace,
} from 'three/tsl';
import {
	NodeUtils,
	NodeFrame,
	NodeMaterial,
	Lighting,
	InspectorBase,
	GLSLNodeBuilder,
	BasicNodeLibrary,
	WebGLCapabilities,
	PMREMNode,
} from 'three/webgpu';

// Limitations
// - VSM shadows not supported
// - MRT not supported
// - Transmission not supported
// - WebGPU postprocessing stack not supported
// - Storage textures not supported
// - Fog / environment do not automatically update - must call "dispose"
// - instanced mesh geometry cannot be shared

const _geometryCacheKeys = new WeakMap();

function onGeometryDispose( { target } ) {

	target.removeEventListener( 'dispose', onGeometryDispose );
	_geometryCacheKeys.delete( target );

}

// Mirrors RenderObject.getGeometryCacheKey from WebGPURenderer. The attributes impact the resulting shader while morph
// targets are stored in textures so a node build can only be shared if they are equal.
function getGeometryCacheKeys( geometry ) {

	let cacheKeys = _geometryCacheKeys.get( geometry );
	if ( cacheKeys === undefined ) {

		cacheKeys = { attributes: '', morphTargets: '' };

		for ( const name of Object.keys( geometry.attributes ).sort() ) {

			// skip the attributes added by the handler
			if ( /^nodeAttribute\d+$/.test( name ) ) continue;

			const { array, type, itemSize, normalized } = geometry.attributes[ name ];
			cacheKeys.attributes += name + ',' + ( array ? array.constructor.name : type ) + ',' + itemSize + ',' + normalized + ',';

		}

		for ( const name of Object.keys( geometry.morphAttributes ).sort() ) {

			cacheKeys.morphTargets += ',morph-' + name + ',' + geometry.morphAttributes[ name ].map( attribute => attribute.id ).join();

		}

		_geometryCacheKeys.set( geometry, cacheKeys );
		geometry.addEventListener( 'dispose', onGeometryDispose );

	}

	return cacheKeys;

}

// hash any object parameters that will impact the resulting shader so we can force
// a program update
function getObjectHash( object ) {

	const boneCount = object.skeleton ? object.skeleton.bones.length : 0;
	return getGeometryCacheKeys( object.geometry ).attributes + boneCount + ',' + object.receiveShadow;

}

// Mirrors WebGLUniforms.seqWithValue from WebGLRenderer
function generateUniformsList( program, uniforms ) {

	const progUniforms = program.getUniforms();
	const uniformsList = [];

	for ( let i = 0; i < progUniforms.seq.length; i ++ ) {

		const u = progUniforms.seq[ i ];
		if ( u.id in uniforms ) uniformsList.push( u );

	}

	return uniformsList;

}

// Adapts nodes to use WebGLRenderer resources.
class WebGLNodeBuilder extends GLSLNodeBuilder {

	addNode( node ) {

		if ( node.isShadowNode ) {

			node.setupRenderTarget = shadow => {

				return { shadowMap: shadow.map, depthTexture: shadow.map.depthTexture };

			};

			node.updateBefore = () => {

				// no need to rerender shadows since WebGLRenderer is handling it

			};

		} else if ( node instanceof PMREMNode && node._generator === null ) {

			node._generator = new PMREMGenerator( this.renderer._renderer );

		}

		super.addNode( node );

	}

}

// Mirrors NodeBuilderState from WebGPURenderer. Holds the results of a build rather than the builder so the object
// and material it was built with are not kept in memory
class NodeBuilderState {

	constructor( builder, cacheKey ) {

		this.vertexShader = builder.vertexShader;
		this.fragmentShader = builder.fragmentShader;
		this.bufferAttributes = builder.bufferAttributes;
		this.uniforms = [ ...builder.uniforms.vertex, ...builder.uniforms.fragment ];
		this.uniformGroups = builder.uniformGroups;
		this.uniformBufferNames = new Map();
		this.updateNodes = builder.updateNodes;
		this.updateBeforeNodes = builder.updateBeforeNodes;
		this.updateAfterNodes = builder.updateAfterNodes;
		this.objectSpecific = builder.objectSpecific;
		this.cacheKey = cacheKey;
		this.usedTimes = 0;

		for ( const shaderStage of [ 'vertex', 'fragment' ] ) {

			for ( const uniform of builder.uniforms[ shaderStage ] ) {

				if ( uniform.type === 'buffer' ) {

					this.uniformBufferNames.set( uniform, builder.getUniformBufferName( uniform, shaderStage ) );

				}

			}

		}

	}

}

// produce and update reusable nodes for a scene
class SceneContext {

	constructor( renderer, scene ) {

		// TODO: can / should we update the fog and environment node every frame for recompile?
		this.renderer = renderer;
		this.scene = scene;
		this.lightsNode = renderer.lighting.getNode( scene );
		this.fogNode = null;
		this.environmentNode = null;
		this.prevFog = null;
		this.prevEnvironment = null;

	}

	getCacheKey() {

		const { lightsNode, environmentNode, fogNode } = this;
		const lightsHash = lightsNode.getCacheKey();
		const envHash = environmentNode ? environmentNode.getCacheKey() : 0;
		const fogHash = fogNode ? fogNode.getCacheKey() : 0;
		return NodeUtils.hashArray( [ lightsHash, envHash, fogHash ] );

	}

	update() {

		const { scene } = this;

		// update fog
		if ( this.prevFog !== scene.fog ) {

			this.fogNode = this.getFogNode();
			this.prevFog = scene.fog;

		}

		// update environment
		if ( this.prevEnvironment !== scene.environment ) {

			this.environmentNode = this.getEnvironmentNode();
			this.prevEnvironment = scene.environment;

		}

	}

	getFogNode() {

		const { scene } = this;
		if ( scene.fog && scene.fog.isFogExp2 ) {

			const color = reference( 'color', 'color', scene.fog );
			const density = reference( 'density', 'float', scene.fog );
			return fog( color, densityFogFactor( density ) );

		} else if ( scene.fog && scene.fog.isFog ) {

			const color = reference( 'color', 'color', scene.fog );
			const near = reference( 'near', 'float', scene.fog );
			const far = reference( 'far', 'float', scene.fog );
			return fog( color, rangeFogFactor( near, far ) );

		} else {

			return null;

		}

	}

	getEnvironmentNode() {

		const { scene } = this;
		if ( scene.environment && scene.environment.isCubeTexture ) {

			return cubeTexture( scene.environment );

		} else if ( scene.environment && scene.environment.isTexture ) {

			return texture( scene.environment );

		} else {

			return null;

		}

	}

}

class RendererProxy {

	constructor( renderer ) {

		this._renderer = renderer;

		const backend = {
			isWebGPUBackend: false,
			extensions: renderer.extensions,
			gl: renderer.getContext(),
			capabilities: null,
		};

		backend.capabilities = new WebGLCapabilities( backend );

		this.contextNode = context();
		this.inspector = new InspectorBase();
		this.library = new BasicNodeLibrary();
		this.lighting = new Lighting();
		this.backend = backend;

		const self = this;
		return new Proxy( renderer, {

			get( target, property ) {

				return Reflect.get( property in self ? self : target, property );

			},

			set( target, property, value ) {

				return Reflect.set( property in self ? self : target, property, value );

			}

		} );

	}

	hasInitialized() {

		return true;

	}

	getMRT() {

		return null;

	}

	setMRT() {}

	getRenderObjectFunction() {

		return null;

	}

	setRenderObjectFunction() {}

	getCanvasTarget() {

		return null;

	}

	hasCompatibility( name ) {

		if ( name === Compatibility.TEXTURE_COMPARE ) {

			return true;

		}

		return false;

	}

	getCacheKey() {

		return this.toneMapping + this.outputColorSpace;

	}

}

/**
 * Compatibility loader and builder for TSL Node materials in WebGLRenderer.
 */
export class WebGLNodesHandler {

	/**
	 * Constructs a new WebGL node adapter.
	 */
	constructor() {

		this.renderer = null;
		this.nodeFrame = new NodeFrame();
		this.sceneContexts = new WeakMap();
		this.renderDataCache = new Map();
		this.nodeBuilderCache = new Map();
		this.renderStack = [];

		const self = this;
		this.onDisposeMaterialCallback = function () {

			const { renderDataCache } = self;
			renderDataCache.get( this ).forEach( renderData => self.disposeRenderData( renderData ) );
			renderDataCache.delete( this );

			this.removeEventListener( 'dispose', self.onDisposeMaterialCallback );

		};

		this.getOutputCallback = function ( outputNode ) {

			// apply tone mapping and color spaces to the output
			const { outputColorSpace, toneMapping } = self.renderer;
			outputNode = outputNode.toneMapping( toneMapping );
			outputNode = workingToColorSpace( outputNode, outputColorSpace );

			return outputNode;

		};

		this.onBeforeRenderCallback = function ( renderer, scene, camera, geometry, object ) {

			// update node frame references for update nodes
			const { nodeFrame } = self;
			nodeFrame.camera = camera;
			nodeFrame.material = this;
			nodeFrame.object = object;

			// increment "frame" here to force uniform buffers to update for the material, which otherwise only get
			// updated once per frame.
			renderer.info.render.frame ++;

			// force a program update. "needsUpdate" has no effect on node material instances
			const objectHash = getObjectHash( object );
			if ( this.prevObjectHash !== objectHash ) {

				this.prevObjectHash = objectHash;
				renderer.properties.get( this ).__version = - 1;

			}

		};

		this.customProgramCacheKeyCallback = function () {

			const { renderStack, renderer, nodeFrame } = self;
			const sceneHash = renderStack[ renderStack.length - 1 ].sceneContext.getCacheKey();
			const materialHash = this.constructor.prototype.customProgramCacheKey.call( this );
			const rendererHash = renderer.getCacheKey();
			this.materialHash = materialHash;

			return materialHash + sceneHash + rendererHash + getObjectHash( nodeFrame.object );

		};

	}

	setRenderer( renderer ) {

		const rendererProxy = new RendererProxy( renderer );
		this.nodeFrame.renderer = rendererProxy;
		this.renderer = rendererProxy;

	}

	// updates the nodes and uniforms before an object is drawn, returning whether the material uniforms must be uploaded
	updateForRender( material, object, program, materialProperties ) {

		const renderData = this.getRenderData( material, object, program.cacheKey );
		if ( renderData.uniformsList === null ) {

			renderData.uniformsList = generateUniformsList( program, renderData.uniforms );

		}

		const needsUpload = materialProperties.renderData !== renderData;
		material.uniformsGroups = renderData.uniformsGroups;
		materialProperties.renderData = renderData;
		materialProperties.uniforms = renderData.uniforms;
		materialProperties.uniformsList = renderData.uniformsList;

		this.nodeFrame.material = material;
		this.nodeFrame.object = object;
		this.updateNodes( renderData.nodeBuilderState );

		return needsUpload;

	}

	// updates the nodes after an object is drawn
	updateAfter( material, object, materialProperties ) {

		const { nodeFrame } = this;
		nodeFrame.material = material;
		nodeFrame.object = object;

		for ( const node of materialProperties.renderData.nodeBuilderState.updateAfterNodes ) {

			nodeFrame.updateAfterNode( node );

		}

	}

	renderStart( scene, camera, targetScene = scene ) {

		const { nodeFrame, renderStack, renderer, sceneContexts } = this;
		nodeFrame.update();
		nodeFrame.camera = camera;
		nodeFrame.scene = targetScene;
		nodeFrame.frameId ++;

		let sceneContext = sceneContexts.get( targetScene );
		if ( ! sceneContext ) {

			sceneContext = new SceneContext( renderer, targetScene );
			sceneContexts.set( targetScene, sceneContext );

		}

		renderer.lighting.beginRender( targetScene );
		sceneContext.update();
		renderStack.push( { sceneContext, camera } );

	}

	updateLights( lights ) {

		const frame = this.renderStack[ this.renderStack.length - 1 ];
		frame.sceneContext.lightsNode.setLights( lights );

	}

	renderEnd() {

		const { nodeFrame, renderer, renderStack } = this;

		const { sceneContext } = renderStack.pop();
		renderer.lighting.finishRender( sceneContext.scene );

		const frame = renderStack[ renderStack.length - 1 ];
		if ( frame ) {

			const { camera, sceneContext } = frame;
			nodeFrame.camera = camera;
			nodeFrame.scene = sceneContext.scene;

		}

	}

	setObject( object, material ) {

		this.nodeFrame.object = object;
		material.customProgramCacheKey = this.customProgramCacheKeyCallback;
		material.onBeforeRender = this.onBeforeRenderCallback;

	}

	build( material, object, parameters, programCacheKey ) {

		const { nodeBuilderState, uniforms } = this.getRenderData( material, object, programCacheKey );

		// set up shaders
		parameters.isRawShaderMaterial = true;
		parameters.glslVersion = GLSL3;
		parameters.vertexShader = nodeBuilderState.vertexShader.replace( /#version 300 es/, '' );
		parameters.fragmentShader = nodeBuilderState.fragmentShader.replace( /#version 300 es/, '' );
		parameters.uniforms = uniforms;

	}

	// Returns the data for drawing an object with a program. Mirrors RenderObject from WebGPURenderer except that it's
	// shared by all objects using the material unless the node build is specific to the object.
	getRenderData( material, object, programCacheKey ) {

		const { renderDataCache } = this;
		if ( ! renderDataCache.has( material ) ) {

			renderDataCache.set( material, new Map() );
			material.addEventListener( 'dispose', this.onDisposeMaterialCallback );

		}

		const materialRenderData = renderDataCache.get( material );
		const cacheKey = programCacheKey + getGeometryCacheKeys( object.geometry ).morphTargets;
		let renderData = materialRenderData.get( cacheKey ) || materialRenderData.get( cacheKey + object.uuid );
		if ( renderData === undefined ) {

			// dispose of the data from before the material's nodes changed
			const { materialHash } = material;
			materialRenderData.forEach( ( data, key ) => {

				if ( data.materialHash !== materialHash ) {

					this.disposeRenderData( data );
					materialRenderData.delete( key );

				}

			} );

			const nodeBuilderState = this.getNodeBuilderState( material, object, cacheKey );
			nodeBuilderState.usedTimes ++;

			renderData = {
				materialHash,
				nodeBuilderState,
				uniforms: this.createUniforms( nodeBuilderState ),
				uniformsGroups: this.collectUniformsGroups( nodeBuilderState ),
				uniformsList: null,
			};
			materialRenderData.set( nodeBuilderState.objectSpecific ? cacheKey + object.uuid : cacheKey, renderData );
			this.updateGeometryAttributes( nodeBuilderState, object.geometry );

		}

		return renderData;

	}

	disposeRenderData( { uniformsGroups, nodeBuilderState } ) {

		uniformsGroups.forEach( u => u.dispose() );

		// remove the node build once it's no longer used
		nodeBuilderState.usedTimes --;
		if ( nodeBuilderState.usedTimes === 0 ) {

			this.nodeBuilderCache.delete( nodeBuilderState.cacheKey );

		}

	}

	// mirrors NodeManager.getForRender from WebGPURenderer
	getNodeBuilderState( material, object, cacheKey ) {

		const { nodeFrame, nodeBuilderCache } = this;
		let nodeBuilderState = nodeBuilderCache.get( cacheKey );
		if ( nodeBuilderState === undefined ) {

			// prepare the frame
			nodeFrame.material = material;
			nodeFrame.object = object;

			let builder = this.createNodeBuilder( material, object );
			try {

				builder.build();

			} catch ( e ) {

				builder = this.createNodeBuilder( new NodeMaterial(), object );
				builder.build();

				console.error( 'THREE.WebGLNodesHandler:', e );

			}

			// reset node frame settings to account for any intermediate renders
			nodeFrame.material = material;
			nodeFrame.object = object;

			nodeBuilderState = new NodeBuilderState( builder, cacheKey );
			if ( builder.objectSpecific === false ) {

				nodeBuilderCache.set( cacheKey, nodeBuilderState );

			}

		}

		return nodeBuilderState;

	}

	createNodeBuilder( material, object ) {

		const { renderer, renderStack, getOutputCallback } = this;

		const {
			camera,
			sceneContext,
		} = renderStack[ renderStack.length - 1 ];

		const {
			fogNode,
			environmentNode,
			lightsNode,
			scene,
		} = sceneContext;

		const builder = new WebGLNodeBuilder( object, renderer );
		builder.scene = scene;
		builder.camera = camera;
		builder.material = material;
		builder.fogNode = fogNode;
		builder.environmentNode = environmentNode;
		builder.lightsNode = lightsNode;
		builder.context.getOutput = getOutputCallback;
		return builder;

	}

	updateGeometryAttributes( nodeBuilderState, geometry ) {

		// TODO: this may cause issues if the material / geometry is used in multiple places

		// add instancing attributes
		nodeBuilderState.bufferAttributes.forEach( v => {

			geometry.setAttribute( v.name, v.node.attribute );

		} );

		// force WebGLAttributes & WebGLBindingStates to refresh
		// could be fixed by running "build" sooner? Or calling "WebGLAttributes" separately for those
		// associated with a material?
		queueMicrotask( () => geometry.dispose() );

	}

	createUniforms( nodeBuilderState ) {

		// add uniforms accessed by WebGLRenderer
		const uniforms = {
			fogColor: { value: new Color() },
			fogNear: { value: 0 },
			fogFar: { value: 0 },
			fogDensity: { value: 0 },
			envMapIntensity: { value: 0 },
			...UniformsUtils.clone( UniformsLib.lights )
		};

		// init uniforms
		for ( const uniform of nodeBuilderState.uniforms ) {

			uniforms[ uniform.name ] = uniform.node;

		}

		return uniforms;

	}

	collectUniformsGroups( nodeBuilderState ) {

		// create UniformsGroups for regular grouped uniforms
		const uniformsGroups = [];
		for ( const key in nodeBuilderState.uniformGroups ) {

			const { uniforms } = nodeBuilderState.uniformGroups[ key ];
			const group = new UniformsGroup();
			group.name = key;
			group.uniforms = uniforms.map( node => node.nodeUniform );
			uniformsGroups.push( group );

		}

		// buffer uniforms are all nested in groups
		nodeBuilderState.uniformBufferNames.forEach( ( name, uniform ) => {

			const group = new UniformsGroup();
			group.name = name;
			group.uniforms = [ uniform ];
			uniformsGroups.push( group );

		} );

		return uniformsGroups;

	}

	updateNodes( nodeBuilderState ) {

		const { nodeFrame } = this;
		const { material, object } = nodeFrame;
		nodeFrame.renderId ++;

		// update nodes before render
		for ( const node of nodeBuilderState.updateBeforeNodes ) {

			nodeFrame.updateBeforeNode( node );

		}

		// reset node frame settings to account for any intermediate renders
		nodeFrame.material = material;
		nodeFrame.object = object;

		// update nodes for render
		for ( const node of nodeBuilderState.updateNodes ) {

			nodeFrame.updateNode( node );

		}

	}

}
