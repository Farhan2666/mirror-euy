/**
 * Draws Android I420 frames straight into the displayed canvas, as in the
 * original receiver. Rotation stays on the GPU. Optional annotations are a
 * separate texture, uploaded only when they change, never a video-frame copy.
 * The preserved drawing buffer is also the screenshot/captureStream source.
 */
export class YuvWebGLRenderer {
  private readonly gl: WebGLRenderingContext;
  private readonly yuvProgram: RenderProgram;
  private rgbaProgram: RenderProgram | null = null;
  private readonly positionBuffer: WebGLBuffer;
  private readonly coordinateBuffer: WebGLBuffer;
  private readonly yTex: WebGLTexture;
  private readonly uTex: WebGLTexture;
  private readonly vTex: WebGLTexture;
  private imageTex: WebGLTexture | null = null;
  private overlayTex: WebGLTexture | null = null;
  private activeProgram: RenderProgram | null = null;
  // Keep YUV texture storage until the video dimensions actually change.
  private textureWidth = 0;
  private textureHeight = 0;
  private sourceWidth = 0;
  private sourceHeight = 0;
  private rotation = 0;
  private frameType: 'yuv' | 'image' | null = null;
  private hasOverlay = false;
  private disposed = false;

  constructor(private readonly canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl', {
      preserveDrawingBuffer: true, alpha: false, antialias: false, depth: false, stencil: false,
    });
    if (!gl) throw new Error('WebGL tidak tersedia');
    this.gl = gl;
    this.yuvProgram = this.createProgram(`
      precision mediump float;
      varying vec2 v_texCoord;
      uniform sampler2D y_tex;
      uniform sampler2D u_tex;
      uniform sampler2D v_tex;
      void main() {
        float y = (texture2D(y_tex, v_texCoord).r - 0.062745) * 1.164383;
        float u = texture2D(u_tex, v_texCoord).r - 0.5;
        float v = texture2D(v_tex, v_texCoord).r - 0.5;
        float r = y + 1.596027 * v;
        float g = y - 0.391762 * u - 0.812968 * v;
        float b = y + 2.017232 * u;
        gl_FragColor = vec4(clamp(vec3(r, g, b), 0.0, 1.0), 1.0);
      }
    `);
    this.positionBuffer = this.createBuffer(new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]));
    this.coordinateBuffer = this.createBuffer(new Float32Array([0, 1, 1, 1, 0, 0, 1, 0]));
    this.bindProgram(this.yuvProgram);
    this.yTex = this.createTexture(0);
    this.uTex = this.createTexture(1);
    this.vTex = this.createTexture(2);
    gl.uniform1i(gl.getUniformLocation(this.yuvProgram.program, 'y_tex'), 0);
    gl.uniform1i(gl.getUniformLocation(this.yuvProgram.program, 'u_tex'), 1);
    gl.uniform1i(gl.getUniformLocation(this.yuvProgram.program, 'v_tex'), 2);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  }

  private createProgram(fragmentSource: string): RenderProgram {
    const gl = this.gl;
    const compile = (type: number, source: string) => {
      const shader = gl.createShader(type);
      if (!shader) throw new Error('Shader video tidak tersedia.');
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        const detail = gl.getShaderInfoLog(shader);
        gl.deleteShader(shader);
        throw new Error(`Shader video gagal: ${detail || 'kompilasi gagal'}`);
      }
      return shader;
    };
    const vertex = compile(gl.VERTEX_SHADER, `
      attribute vec2 a_position;
      attribute vec2 a_texCoord;
      uniform mat2 u_rotation;
      varying vec2 v_texCoord;
      void main() {
        gl_Position = vec4(u_rotation * a_position, 0.0, 1.0);
        v_texCoord = a_texCoord;
      }
    `);
    const fragment = compile(gl.FRAGMENT_SHADER, fragmentSource);
    const program = gl.createProgram();
    if (!program) throw new Error('Program video tidak tersedia.');
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const detail = gl.getProgramInfoLog(program);
      gl.deleteProgram(program);
      throw new Error(`Program video gagal: ${detail || 'link gagal'}`);
    }
    return {
      program,
      position: gl.getAttribLocation(program, 'a_position'),
      coordinate: gl.getAttribLocation(program, 'a_texCoord'),
      rotation: gl.getUniformLocation(program, 'u_rotation'),
      image: gl.getUniformLocation(program, 'image_tex'),
    };
  }

  private createBuffer(values: Float32Array): WebGLBuffer {
    const gl = this.gl;
    const buffer = gl.createBuffer();
    if (!buffer) throw new Error('Buffer video tidak tersedia.');
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, values, gl.STATIC_DRAW);
    return buffer;
  }

  private bindProgram(program: RenderProgram): void {
    if (this.activeProgram === program) return;
    const gl = this.gl;
    gl.useProgram(program.program);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.positionBuffer);
    gl.enableVertexAttribArray(program.position);
    gl.vertexAttribPointer(program.position, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.coordinateBuffer);
    gl.enableVertexAttribArray(program.coordinate);
    gl.vertexAttribPointer(program.coordinate, 2, gl.FLOAT, false, 0, 0);
    this.activeProgram = program;
  }

  private createTexture(unit: number): WebGLTexture {
    const gl = this.gl;
    const texture = gl.createTexture();
    if (!texture) throw new Error('Tekstur video tidak tersedia.');
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }

  private imageProgram(): RenderProgram {
    return this.rgbaProgram ??= this.createProgram(`
      precision mediump float;
      varying vec2 v_texCoord;
      uniform sampler2D image_tex;
      void main() { gl_FragColor = texture2D(image_tex, v_texCoord); }
    `);
  }

  render(yuv: Uint8Array, width: number, height: number, rotation = 0): void {
    if (this.disposed) return;
    const gl = this.gl;
    const ySize = width * height;
    const uvW = width >> 1;
    const uvH = height >> 1;
    const uvSize = uvW * uvH;
    if (width < 2 || height < 2 || yuv.byteLength < ySize + uvSize * 2) throw new Error('Frame video Android tidak lengkap.');
    const reuse = this.textureWidth === width && this.textureHeight === height;
    const upload = (unit: number, texture: WebGLTexture, w: number, h: number, plane: Uint8Array) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      if (reuse) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.LUMINANCE, gl.UNSIGNED_BYTE, plane);
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, w, h, 0, gl.LUMINANCE, gl.UNSIGNED_BYTE, plane);
    };
    upload(0, this.yTex, width, height, yuv.subarray(0, ySize));
    upload(1, this.uTex, uvW, uvH, yuv.subarray(ySize, ySize + uvSize));
    upload(2, this.vTex, uvW, uvH, yuv.subarray(ySize + uvSize, ySize + uvSize * 2));
    this.textureWidth = width;
    this.textureHeight = height;
    this.sourceWidth = width;
    this.sourceHeight = height;
    this.frameType = 'yuv';
    this.redraw(rotation);
  }

  /** Legacy JPEG senders use the same displayed WebGL canvas. */
  renderImage(source: TexImageSource, width: number, height: number, rotation = 0): void {
    if (this.disposed) return;
    const gl = this.gl;
    this.imageTex ??= this.createTexture(3);
    gl.activeTexture(gl.TEXTURE0 + 3);
    gl.bindTexture(gl.TEXTURE_2D, this.imageTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    this.sourceWidth = width;
    this.sourceHeight = height;
    this.frameType = 'image';
    this.redraw(rotation);
  }

  /** Call only after annotations change; ordinary video frames never upload it. */
  setOverlay(source: HTMLCanvasElement | null): void {
    if (this.disposed) return;
    this.hasOverlay = source !== null;
    if (!source) return;
    const gl = this.gl;
    this.overlayTex ??= this.createTexture(4);
    gl.activeTexture(gl.TEXTURE0 + 4);
    gl.bindTexture(gl.TEXTURE_2D, this.overlayTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
  }

  /** Redraw rotation/annotations from GPU textures without retaining/copying YUV. */
  redraw(rotation = this.rotation): void {
    if (this.disposed || !this.frameType) return;
    this.rotation = ((rotation % 360) + 360) % 360;
    const turn = this.rotation;
    const width = turn % 180 ? this.sourceHeight : this.sourceWidth;
    const height = turn % 180 ? this.sourceWidth : this.sourceHeight;
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    const gl = this.gl;
    gl.viewport(0, 0, width, height);
    gl.disable(gl.BLEND);
    const program = this.frameType === 'yuv' ? this.yuvProgram : this.imageProgram();
    this.bindProgram(program);
    gl.uniformMatrix2fv(program.rotation, false, rotationMatrix(turn));
    if (this.frameType === 'image') gl.uniform1i(program.image, 3);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    if (this.hasOverlay) {
      const overlay = this.imageProgram();
      this.bindProgram(overlay);
      gl.uniformMatrix2fv(overlay.rotation, false, rotationMatrix(0));
      gl.uniform1i(overlay.image, 4);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.disable(gl.BLEND);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const gl = this.gl;
    for (const texture of [this.yTex, this.uTex, this.vTex, this.imageTex, this.overlayTex]) if (texture) gl.deleteTexture(texture);
    gl.deleteBuffer(this.positionBuffer);
    gl.deleteBuffer(this.coordinateBuffer);
    gl.deleteProgram(this.yuvProgram.program);
    if (this.rgbaProgram) gl.deleteProgram(this.rgbaProgram.program);
  }
}

interface RenderProgram {
  program: WebGLProgram;
  position: number;
  coordinate: number;
  rotation: WebGLUniformLocation | null;
  image: WebGLUniformLocation | null;
}

const ROTATIONS: Record<number, Float32Array> = {
  0: new Float32Array([1, 0, 0, 1]),
  90: new Float32Array([0, -1, 1, 0]),
  180: new Float32Array([-1, 0, 0, -1]),
  270: new Float32Array([0, 1, -1, 0]),
};
function rotationMatrix(turn: number): Float32Array { return ROTATIONS[turn] ?? ROTATIONS[0]; }
