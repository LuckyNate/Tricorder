#extension GL_OES_EGL_image_external : require

precision mediump float;

varying vec2 v_TexCoord;
uniform samplerExternalOES s_TextureMap;

void main() {
  gl_FragColor = texture2D(s_TextureMap, v_TexCoord);
}
