#include <GL/glut.h>
#include <GL/glu.h>
#include <gl4esinit.h>
#include <emscripten.h>
#include <emscripten/html5.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#define GLFW_INCLUDE_NONE
#include <GLFW/glfw3.h>

extern void *emscripten_GetProcAddress(const char *name);
extern int __real_glutCreateWindow(const char *title);
extern void __real_glutMainLoop(void);
extern void __real_glutSwapBuffers(void);
extern void __real_emscripten_cancel_main_loop(void);
extern void __real_glfwMakeContextCurrent(GLFWwindow *window);
extern void __real_glfwSwapBuffers(GLFWwindow *window);
extern GLFWwindow *__real_glfwCreateWindow(int width,int height,const char *title,GLFWmonitor *monitor,GLFWwindow *share);
extern void __real_glfwSetWindowTitle(GLFWwindow *window,const char *title);
static int initialized;
static void framebuffer_size(int *width, int *height) {
  emscripten_get_canvas_element_size("#canvas", width, height);
}
static void initialize_graphics(void) {
  if (initialized) return;
  setenv("LIBGL_NOBANNER", "1", 0);
  set_getprocaddress(emscripten_GetProcAddress);
  set_getmainfbsize(framebuffer_size);
  initialize_gl4es(); initialized = 1;
  int w, h; framebuffer_size(&w, &h); glViewport(0, 0, w, h);
}
EMSCRIPTEN_KEEPALIVE void gllab_auto_flush(void) {
  if (initialized) glFlush();
}
int __wrap_glutCreateWindow(const char *title) {
  int window = __real_glutCreateWindow(title);
  if (window) initialize_graphics();
  EM_ASM({ if (Module.gllabEvent) Module.gllabEvent('title', UTF8ToString($0)); }, title);
  return window;
}
void __wrap_glfwMakeContextCurrent(GLFWwindow *window) {
  __real_glfwMakeContextCurrent(window);
  if (window) initialize_graphics();
}
void __wrap_glfwSwapBuffers(GLFWwindow *window) {
  glFlush();
  __real_glfwSwapBuffers(window);
}
GLFWwindow *__wrap_glfwCreateWindow(int width,int height,const char *title,GLFWmonitor *monitor,GLFWwindow *share) {
  GLFWwindow *window=__real_glfwCreateWindow(width,height,title,monitor,share);
  if(window) EM_ASM({ if (Module.gllabEvent) Module.gllabEvent('title',UTF8ToString($0)); },title);
  return window;
}
void __wrap_glfwSetWindowTitle(GLFWwindow *window,const char *title) {
  __real_glfwSetWindowTitle(window,title);
  EM_ASM({ if (Module.gllabEvent) Module.gllabEvent('title',UTF8ToString($0)); },title);
}
void glutSetWindowTitle(const char *title) {
  EM_ASM({ if (Module.gllabEvent) Module.gllabEvent('title', UTF8ToString($0)); }, title);
}
void glutSetIconTitle(const char *title) { glutSetWindowTitle(title); }
void __wrap_glutMainLoop(void) {
  // The upstream GLUT loop schedules callbacks and unwinds main without a
  // runtime keepalive. Preserve Wasm/GL state while those callbacks are active.
  EM_ASM({ noExitRuntime=true; if (Module.gllabEvent) Module.gllabEvent('loopStart', null); });
  __real_glutMainLoop();
}
void __wrap_glutSwapBuffers(void) {
  // WebGL presents its canvas automatically, but GL4ES's queued geometry must
  // first reach WebGL. Desktop swapping implies the same OpenGL flush.
  glFlush();
  __real_glutSwapBuffers();
}
void __wrap_emscripten_cancel_main_loop(void) {
  __real_emscripten_cancel_main_loop();
  EM_ASM({ if (Module.gllabEvent) Module.gllabEvent('loopEnd', null); });
}
void glutLeaveMainLoop(void) {
  emscripten_cancel_main_loop();
  EM_ASM({ if (typeof GLUT !== 'undefined') { GLUT.displayFunc=0; GLUT.idleFunc=0; }
  });
}
void gluOrtho2D(GLdouble l, GLdouble r, GLdouble b, GLdouble t) { glOrtho(l,r,b,t,-1,1); }
void gluPerspective(GLdouble fovy, GLdouble aspect, GLdouble near, GLdouble far) {
  GLdouble top = near * tan(fovy * 3.14159265358979323846 / 360.0);
  glFrustum(-top*aspect, top*aspect, -top, top, near, far);
}
static void normalize(GLdouble v[3]) { GLdouble d=sqrt(v[0]*v[0]+v[1]*v[1]+v[2]*v[2]); if(d) for(int i=0;i<3;i++) v[i]/=d; }
static void cross(const GLdouble a[3],const GLdouble b[3],GLdouble out[3]) {
  out[0]=a[1]*b[2]-a[2]*b[1];out[1]=a[2]*b[0]-a[0]*b[2];out[2]=a[0]*b[1]-a[1]*b[0];
}
void gluLookAt(GLdouble ex,GLdouble ey,GLdouble ez,GLdouble cx,GLdouble cy,GLdouble cz,GLdouble ux,GLdouble uy,GLdouble uz) {
  GLdouble f[3]={cx-ex,cy-ey,cz-ez},up[3]={ux,uy,uz},s[3],u[3];
  normalize(f);cross(f,up,s);normalize(s);cross(s,f,u);
  GLdouble m[16]={s[0],u[0],-f[0],0,s[1],u[1],-f[1],0,s[2],u[2],-f[2],0,0,0,0,1};
  glMultMatrixd(m);glTranslated(-ex,-ey,-ez);
}
void gluPickMatrix(GLdouble x,GLdouble y,GLdouble width,GLdouble height,GLint viewport[4]) {
  if(width<=0||height<=0)return;
  glTranslated((viewport[2]-2*(x-viewport[0]))/width,(viewport[3]-2*(y-viewport[1]))/height,0);
  glScaled(viewport[2]/width,viewport[3]/height,1);
}

/* --- Extended GLU utilities --- */
static void mul_mat4_vec4(const GLdouble m[16], const GLdouble v[4], GLdouble out[4]) {
  for (int i = 0; i < 4; i++) {
    out[i] = m[i] * v[0] + m[4 + i] * v[1] + m[8 + i] * v[2] + m[12 + i] * v[3];
  }
}

static void mul_mat4(const GLdouble a[16], const GLdouble b[16], GLdouble out[16]) {
  for (int c = 0; c < 4; c++) {
    for (int r = 0; r < 4; r++) {
      GLdouble sum = 0.0;
      for (int k = 0; k < 4; k++) sum += a[k * 4 + r] * b[c * 4 + k];
      out[c * 4 + r] = sum;
    }
  }
}

static int invert_mat4(const GLdouble m[16], GLdouble invOut[16]) {
  GLdouble a[4][8];
  for (int r = 0; r < 4; r++) {
    for (int c = 0; c < 4; c++) {
      a[r][c] = m[c * 4 + r];
      a[r][c + 4] = (r == c) ? 1.0 : 0.0;
    }
  }
  for (int c = 0; c < 4; c++) {
    int best = c;
    GLdouble bestAbs = fabs(a[c][c]);
    for (int r = c + 1; r < 4; r++) {
      GLdouble v = fabs(a[r][c]);
      if (v > bestAbs) { bestAbs = v; best = r; }
    }
    if (bestAbs < 1e-18) return 0;
    if (best != c) {
      for (int k = 0; k < 8; k++) {
        GLdouble tmp = a[c][k]; a[c][k] = a[best][k]; a[best][k] = tmp;
      }
    }
    GLdouble pivot = a[c][c];
    for (int k = 0; k < 8; k++) a[c][k] /= pivot;
    for (int r = 0; r < 4; r++) {
      if (r != c) {
        GLdouble factor = a[r][c];
        for (int k = 0; k < 8; k++) a[r][k] -= factor * a[c][k];
      }
    }
  }
  for (int r = 0; r < 4; r++) {
    for (int c = 0; c < 4; c++) invOut[c * 4 + r] = a[r][c + 4];
  }
  return 1;
}

GLint gluProject(GLdouble objX, GLdouble objY, GLdouble objZ,
                 const GLdouble *model, const GLdouble *proj, const GLint *view,
                 GLdouble *winX, GLdouble *winY, GLdouble *winZ) {
  if (!model || !proj || !view || !winX || !winY || !winZ) return GL_FALSE;
  GLdouble in[4] = {objX, objY, objZ, 1.0};
  GLdouble tmp[4], out[4];
  mul_mat4_vec4(model, in, tmp);
  mul_mat4_vec4(proj, tmp, out);
  if (out[3] == 0.0) return GL_FALSE;
  out[0] /= out[3];
  out[1] /= out[3];
  out[2] /= out[3];
  *winX = (GLdouble)view[0] + (GLdouble)view[2] * (out[0] * 0.5 + 0.5);
  *winY = (GLdouble)view[1] + (GLdouble)view[3] * (out[1] * 0.5 + 0.5);
  *winZ = out[2] * 0.5 + 0.5;
  return GL_TRUE;
}

GLint gluUnProject4(GLdouble winX, GLdouble winY, GLdouble winZ, GLdouble clipW,
                    const GLdouble *model, const GLdouble *proj, const GLint *view,
                    GLdouble nearVal, GLdouble farVal,
                    GLdouble *objX, GLdouble *objY, GLdouble *objZ, GLdouble *objW) {
  if (!model || !proj || !view || !objX || !objY || !objZ || !objW) return GL_FALSE;
  if (view[2] == 0 || view[3] == 0 || farVal == nearVal) return GL_FALSE;
  GLdouble pm[16], inv[16];
  mul_mat4(proj, model, pm);
  if (!invert_mat4(pm, inv)) return GL_FALSE;
  GLdouble in[4];
  in[0] = (winX - (GLdouble)view[0]) / (GLdouble)view[2] * 2.0 - 1.0;
  in[1] = (winY - (GLdouble)view[1]) / (GLdouble)view[3] * 2.0 - 1.0;
  in[2] = (winZ - nearVal) / (farVal - nearVal) * 2.0 - 1.0;
  in[3] = clipW;
  GLdouble out[4];
  mul_mat4_vec4(inv, in, out);
  if (out[3] == 0.0) return GL_FALSE;
  *objX = out[0];
  *objY = out[1];
  *objZ = out[2];
  *objW = out[3];
  return GL_TRUE;
}

GLint gluUnProject(GLdouble winX, GLdouble winY, GLdouble winZ,
                   const GLdouble *model, const GLdouble *proj, const GLint *view,
                   GLdouble *objX, GLdouble *objY, GLdouble *objZ) {
  if (!objX || !objY || !objZ) return GL_FALSE;
  GLdouble ox, oy, oz, ow;
  if (!gluUnProject4(winX, winY, winZ, 1.0, model, proj, view, 0.0, 1.0, &ox, &oy, &oz, &ow)) {
    return GL_FALSE;
  }
  if (ow == 0.0) return GL_FALSE;
  *objX = ox / ow;
  *objY = oy / ow;
  *objZ = oz / ow;
  return GL_TRUE;
}

const GLubyte *gluErrorString(GLenum errorCode) {
  switch (errorCode) {
    case GL_NO_ERROR: return (const GLubyte *)"no error";
    case GL_INVALID_ENUM:
    case GLU_INVALID_ENUM: return (const GLubyte *)"invalid enumerant";
    case GL_INVALID_VALUE:
    case GLU_INVALID_VALUE: return (const GLubyte *)"invalid value";
    case GL_INVALID_OPERATION:
    case GLU_INVALID_OPERATION: return (const GLubyte *)"invalid operation";
    case GL_STACK_OVERFLOW: return (const GLubyte *)"stack overflow";
    case GL_STACK_UNDERFLOW: return (const GLubyte *)"stack underflow";
    case GL_OUT_OF_MEMORY:
    case GLU_OUT_OF_MEMORY: return (const GLubyte *)"out of memory";
    case 0x0506: /* GL_INVALID_FRAMEBUFFER_OPERATION */
      return (const GLubyte *)"invalid framebuffer operation";
    case 0x8031: /* GL_TABLE_TOO_LARGE */
      return (const GLubyte *)"table too large";
    default: return (const GLubyte *)"unknown error";
  }
}

const GLubyte *gluGetString(GLenum name) {
  switch (name) {
    case GLU_VERSION: return (const GLubyte *)"1.3";
    case GLU_EXTENSIONS: return (const GLubyte *)"";
    default: return NULL;
  }
}

static int glu_format_components(GLenum format) {
  switch (format) {
    case GL_COLOR_INDEX:
    case GL_STENCIL_INDEX:
    case GL_DEPTH_COMPONENT:
    case GL_RED:
    case GL_GREEN:
    case GL_BLUE:
    case GL_ALPHA:
    case GL_LUMINANCE:
      return 1;
    case GL_LUMINANCE_ALPHA:
      return 2;
    case GL_RGB:
#ifdef GL_BGR
    case GL_BGR:
#endif
      return 3;
    case GL_RGBA:
#ifdef GL_BGRA
    case GL_BGRA:
#endif
      return 4;
    default:
      return 0;
  }
}

GLint gluScaleImage(GLenum format, GLsizei wIn, GLsizei hIn, GLenum typeIn, const void *dataIn,
                    GLsizei wOut, GLsizei hOut, GLenum typeOut, GLvoid *dataOut) {
  int comps = glu_format_components(format);
  if (!comps) return GLU_INVALID_ENUM;
  if (wIn <= 0 || hIn <= 0 || wOut <= 0 || hOut <= 0 || !dataIn || !dataOut) return GLU_INVALID_VALUE;
  if (typeIn == GL_UNSIGNED_BYTE && typeOut == GL_UNSIGNED_BYTE) {
    const unsigned char *src = (const unsigned char *)dataIn;
    unsigned char *dst = (unsigned char *)dataOut;
    for (GLsizei y = 0; y < hOut; y++) {
      double fy = (hOut > 1) ? (((double)y + 0.5) * (double)hIn / (double)hOut - 0.5) : 0.0;
      if (fy < 0.0) fy = 0.0;
      if (fy > (double)(hIn - 1)) fy = (double)(hIn - 1);
      int y0 = (int)floor(fy);
      int y1 = (y0 + 1 < hIn) ? (y0 + 1) : y0;
      double ty = fy - (double)y0;
      for (GLsizei x = 0; x < wOut; x++) {
        double fx = (wOut > 1) ? (((double)x + 0.5) * (double)wIn / (double)wOut - 0.5) : 0.0;
        if (fx < 0.0) fx = 0.0;
        if (fx > (double)(wIn - 1)) fx = (double)(wIn - 1);
        int x0 = (int)floor(fx);
        int x1 = (x0 + 1 < wIn) ? (x0 + 1) : x0;
        double tx = fx - (double)x0;
        const unsigned char *p00 = src + ((size_t)y0 * (size_t)wIn + (size_t)x0) * (size_t)comps;
        const unsigned char *p10 = src + ((size_t)y0 * (size_t)wIn + (size_t)x1) * (size_t)comps;
        const unsigned char *p01 = src + ((size_t)y1 * (size_t)wIn + (size_t)x0) * (size_t)comps;
        const unsigned char *p11 = src + ((size_t)y1 * (size_t)wIn + (size_t)x1) * (size_t)comps;
        unsigned char *out = dst + ((size_t)y * (size_t)wOut + (size_t)x) * (size_t)comps;
        for (int c = 0; c < comps; c++) {
          double top = p00[c] * (1.0 - tx) + p10[c] * tx;
          double bot = p01[c] * (1.0 - tx) + p11[c] * tx;
          double v = top * (1.0 - ty) + bot * ty + 0.5;
          if (v < 0.0) v = 0.0;
          if (v > 255.0) v = 255.0;
          out[c] = (unsigned char)v;
        }
      }
    }
    return 0;
  }
  if (typeIn == GL_FLOAT && typeOut == GL_FLOAT) {
    const float *src = (const float *)dataIn;
    float *dst = (float *)dataOut;
    for (GLsizei y = 0; y < hOut; y++) {
      double fy = (hOut > 1) ? (((double)y + 0.5) * (double)hIn / (double)hOut - 0.5) : 0.0;
      if (fy < 0.0) fy = 0.0;
      if (fy > (double)(hIn - 1)) fy = (double)(hIn - 1);
      int y0 = (int)floor(fy);
      int y1 = (y0 + 1 < hIn) ? (y0 + 1) : y0;
      double ty = fy - (double)y0;
      for (GLsizei x = 0; x < wOut; x++) {
        double fx = (wOut > 1) ? (((double)x + 0.5) * (double)wIn / (double)wOut - 0.5) : 0.0;
        if (fx < 0.0) fx = 0.0;
        if (fx > (double)(wIn - 1)) fx = (double)(wIn - 1);
        int x0 = (int)floor(fx);
        int x1 = (x0 + 1 < wIn) ? (x0 + 1) : x0;
        double tx = fx - (double)x0;
        const float *p00 = src + ((size_t)y0 * (size_t)wIn + (size_t)x0) * (size_t)comps;
        const float *p10 = src + ((size_t)y0 * (size_t)wIn + (size_t)x1) * (size_t)comps;
        const float *p01 = src + ((size_t)y1 * (size_t)wIn + (size_t)x0) * (size_t)comps;
        const float *p11 = src + ((size_t)y1 * (size_t)wIn + (size_t)x1) * (size_t)comps;
        float *out = dst + ((size_t)y * (size_t)wOut + (size_t)x) * (size_t)comps;
        for (int c = 0; c < comps; c++) {
          double top = (double)p00[c] * (1.0 - tx) + (double)p10[c] * tx;
          double bot = (double)p01[c] * (1.0 - tx) + (double)p11[c] * tx;
          out[c] = (float)(top * (1.0 - ty) + bot * ty);
        }
      }
    }
    return 0;
  }
  return GLU_INVALID_ENUM;
}

GLint gluBuild2DMipmaps(GLenum target, GLint internalFormat, GLsizei width, GLsizei height,
                        GLenum format, GLenum type, const void *data) {
  if (width <= 0 || height <= 0) return GLU_INVALID_VALUE;
  glTexImage2D(target, 0, internalFormat, width, height, 0, format, type, data);
  glGenerateMipmap(target);
  return 0;
}

GLint gluBuild1DMipmaps(GLenum target, GLint internalFormat, GLsizei width,
                        GLenum format, GLenum type, const void *data) {
  if (width <= 0) return GLU_INVALID_VALUE;
  glTexImage1D(target, 0, internalFormat, width, 0, format, type, data);
  return 0;
}

/* --- Classic GLUT & FreeGLUT compatibility stubs --- */
static int gllab_ignore_key_repeat = 0;
static int gllab_key_repeat_mode = GLUT_KEY_REPEAT_DEFAULT;
static void (*gllab_visibility_cb)(int) = NULL;
static void (*gllab_window_status_cb)(int) = NULL;
static void (*gllab_menu_state_cb)(int) = NULL;
static void (*gllab_menu_status_cb)(int, int, int) = NULL;
static void (*gllab_close_cb)(void) = NULL;
static void *gllab_window_data = NULL;

void glutIgnoreKeyRepeat(int ignore) { gllab_ignore_key_repeat = ignore ? 1 : 0; }
void glutSetKeyRepeat(int repeatMode) { gllab_key_repeat_mode = repeatMode; }
void glutVisibilityFunc(void (*func)(int state)) { gllab_visibility_cb = func; }
void glutWindowStatusFunc(void (*func)(int state)) { gllab_window_status_cb = func; }
void glutMenuStateFunc(void (*func)(int state)) { gllab_menu_state_cb = func; }
void glutMenuStatusFunc(void (*func)(int status, int x, int y)) { gllab_menu_status_cb = func; }
void glutPostWindowRedisplay(int win) { (void)win; glutPostRedisplay(); }
void glutPushWindow(void) {}
void glutPopWindow(void) {}
void glutWarpPointer(int x, int y) { (void)x; (void)y; }

void glutInitDisplayString(const char *string) {
  if (!string) return;
  unsigned int mode = GLUT_RGBA;
  if (strstr(string, "double")) mode |= GLUT_DOUBLE;
  if (strstr(string, "depth")) mode |= GLUT_DEPTH;
  if (strstr(string, "stencil")) mode |= GLUT_STENCIL;
  if (strstr(string, "alpha")) mode |= GLUT_ALPHA;
  if (strstr(string, "samples")) mode |= GLUT_MULTISAMPLE;
  if (strstr(string, "accum")) mode |= GLUT_ACCUM;
  glutInitDisplayMode(mode);
}

void glutReportErrors(void) {
  if (!initialized) return;
  GLenum err;
  while ((err = glGetError()) != GL_NO_ERROR) {
    fprintf(stderr, "GL error: %s\n", (const char *)gluErrorString(err));
  }
}

int glutExtensionSupported(const char *name) {
  if (!initialized || !name || !*name) return 0;
  const char *exts = (const char *)glGetString(GL_EXTENSIONS);
  if (!exts) return 0;
  size_t len = strlen(name);
  const char *p = exts;
  while ((p = strstr(p, name)) != NULL) {
    int left_ok = (p == exts || p[-1] == ' ');
    int right_ok = (p[len] == '\0' || p[len] == ' ');
    if (left_ok && right_ok) return 1;
    p += len;
  }
  return 0;
}

int glutDeviceGet(GLenum type) {
  switch (type) {
    case GLUT_HAS_KEYBOARD: return 1;
    case GLUT_HAS_MOUSE: return 1;
    case GLUT_NUM_MOUSE_BUTTONS: return 3;
    case GLUT_DEVICE_IGNORE_KEY_REPEAT: return gllab_ignore_key_repeat;
    case GLUT_DEVICE_KEY_REPEAT: return gllab_key_repeat_mode;
    default: return 0;
  }
}

int glutLayerGet(GLenum type) {
  switch (type) {
    case GLUT_LAYER_IN_USE: return GLUT_NORMAL;
    default: return 0;
  }
}

void glutSetOption(GLenum option, int value) {
  EM_ASM({
    if (typeof GLLabInput !== 'undefined') {
      if ($0 === 0x01F9) GLLabInput.actionOnWindowClose = $1;
    }
  }, (int)option, value);
}

void glutMainLoopEvent(void) {
  if (initialized) glFlush();
}

void glutCloseFunc(void (*cb)(void)) { gllab_close_cb = cb; }
void glutWMCloseFunc(void (*cb)(void)) { gllab_close_cb = cb; }

void glutLeaveFullScreen(void) {
  EM_ASM({
    if (typeof Browser !== 'undefined' && Browser.exitFullscreen) Browser.exitFullscreen();
    else if (typeof document !== 'undefined' && document.fullscreenElement && document.exitFullscreen) document.exitFullscreen();
  });
}

void glutFullScreenToggle(void) {
  int isFs = EM_ASM_INT({
    return (typeof document !== 'undefined' && (document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement)) ? 1 : 0;
  });
  if (isFs) glutLeaveFullScreen();
  else glutFullScreen();
}

void glutInitContextVersion(int major, int minor) {
  EM_ASM({
    if (typeof GLLabInput !== 'undefined') {
      GLLabInput.ctxMajor = $0;
      GLLabInput.ctxMinor = $1;
    }
  }, major, minor);
}

void glutInitContextProfile(int profile) {
  EM_ASM({
    if (typeof GLLabInput !== 'undefined') GLLabInput.ctxProfile = $0;
  }, profile);
}

void glutInitContextFlags(int flags) {
  EM_ASM({
    if (typeof GLLabInput !== 'undefined') GLLabInput.ctxFlags = $0;
  }, flags);
}

void *glutGetProcAddress(const char *procName) {
  return emscripten_GetProcAddress(procName);
}

void glutSetWindowData(void *data) { gllab_window_data = data; }
void *glutGetWindowData(void) { return gllab_window_data; }
