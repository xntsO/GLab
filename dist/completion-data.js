import {glCalls, glConstants} from './gl-symbols.js?v=1';
import {reference} from './gl-reference.js?v=1';

function entry(name, kind, detail = '') {
  return {name, lower:name.toLowerCase(), kind, detail};
}
function call(signature) {
  const i = signature.indexOf('(');
  return entry(signature.slice(0, i), 'function', signature.slice(i));
}
const words = (text, kind) => text.trim().split(/\s+/).map(name => entry(name, kind));
const names = new Map();
function register(item) {
  if (!names.has(item.name)) names.set(item.name, item);
}

// Lab calls come first. Keep every other matching symbol reachable by scrolling.
for (const {signature} of reference) if (signature.includes('(')) register(call(signature));
for (const signature of glCalls) register(call(signature));
for (const {name} of reference) if (name.startsWith('GL_')) register(entry(name, 'constant'));
for (const id of glConstants) register(entry(id, 'constant'));
for (const item of words('GLint GLuint GLfloat GLdouble GLsizei GLenum GLboolean GLbitfield GLubyte GLbyte GLshort GLushort GLchar GLclampf GLvoid GLUquadric GLFWwindow GLFWmonitor', 'type')) register(item);

const standard = [
  'printf(format, ...)', 'scanf(format, ...)', 'puts(string)', 'putchar(character)', 'getchar()',
  'fprintf(stream, format, ...)', 'fgets(buffer, size, stream)', 'sprintf(buffer, format, ...)',
  'sin(angle)', 'cos(angle)', 'tan(angle)', 'sinf(angle)', 'cosf(angle)', 'tanf(angle)',
  'asin(value)', 'acos(value)', 'atan(value)', 'atan2(y, x)', 'sqrt(value)', 'sqrtf(value)',
  'pow(base, exponent)', 'fabs(value)', 'abs(value)', 'floor(value)', 'ceil(value)', 'round(value)',
  'fmod(value, divisor)', 'rand()', 'srand(seed)', 'time(timer)', 'exit(status)',
  'strlen(string)', 'strcmp(left, right)', 'strcpy(destination, source)', 'memset(ptr, value, size)',
  'memcpy(destination, source, size)', 'malloc(bytes)', 'free(ptr)'
].map(call);
for (const item of standard) register(item);
for (const signature of [
  'orbitInstall(click)', 'orbitApply()', 'orbitReset()', 'orbitMotion(x, y)', 'orbitMouse(button, state, x, y)',
  'emscripten_set_main_loop(callback, fps, simulateInfiniteLoop)',
  'emscripten_set_main_loop_arg(callback, argument, fps, simulateInfiniteLoop)', 'emscripten_cancel_main_loop()'
]) register(call(signature));
for (const item of words('void int float double char bool long short unsigned signed size_t', 'type')) register(item);
for (const item of words('return if else for while do switch case break continue default const static extern inline struct enum typedef union sizeof volatile goto', 'keyword')) register(item);
for (const item of words('NULL true false M_PI EXIT_SUCCESS EXIT_FAILURE', 'constant')) register(item);

const cpp = [
  ...words('auto class public private protected using namespace constexpr nullptr new delete template typename virtual override this static_cast const_cast reinterpret_cast try catch throw', 'keyword'),
  ...words('std cout cin cerr endl', 'name'), ...words('string vector array pair', 'type'),
  ...['min(a, b)', 'max(a, b)', 'swap(a, b)', 'sort(first, last)', 'getline(stream, string)', 'to_string(value)'].map(call)
];
const namespace = cpp.filter(item => item.kind !== 'keyword' && item.name !== 'std');
const frequent = `glBegin glEnd glVertex2f glVertex3f glVertex2i glColor3f glClear glClearColor glFlush
  glMatrixMode glLoadIdentity glTranslatef glRotatef glScalef gluOrtho2D gluPerspective gluLookAt
  glutInit glutInitDisplayMode glutInitWindowSize glutInitWindowPosition glutCreateWindow glutDisplayFunc
  glutMainLoop glutSwapBuffers glutPostRedisplay glfwInit glfwCreateWindow glfwMakeContextCurrent
  glfwWindowShouldClose glfwPollEvents glfwSwapBuffers glfwTerminate`.split(/\s+/);
const common = [...new Set([...frequent.map(name => names.get(name)).filter(Boolean), ...names.values()])];
const builtins = new Set([...names.keys(), ...cpp.map(item => item.name)]);
const headers = words('GL/glut.h GL/freeglut.h GL/gl.h GL/glu.h GL/orbit.h GLFW/glfw3.h glut.h freeglut.h stdio.h stdlib.h math.h string.h time.h stdbool.h windows.h emscripten.h', 'header');
const cppHeaders = words('iostream cmath cstdlib cstdio string vector array algorithm iomanip ctime', 'header');
const directives = words('#include #define #ifndef #ifdef #endif #pragma #else', 'directive');

// A small source index for lab functions, variables and macros, including definitions
// below the caret. Keep comments and quoted examples out of suggestions.
export function sourceEntries(source) {
  const local = new Map();
  function add(item) {
    if (!builtins.has(item.name) && !local.has(item.name)) local.set(item.name, item);
  }
  const code = source.replace(/\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, ' ');
  for (const [, name] of code.matchAll(/^\s*#\s*define\s+([A-Za-z_]\w*)/gm)) add(entry(name, 'constant'));
  const declarations = /(?:^|[;{}])\s*(?:(?:static|inline|constexpr|extern|const|unsigned|signed|virtual)\s+)*([A-Za-z_]\w*(?:::\w+)*)(?:\s+|\s*[*&]+\s*)([A-Za-z_]\w*)\s*(?:\(([^();{}]*)\)\s*(?:const\s*)?(?=[{;])|(?=[=,;[\{]))/gm;
  for (const [, type, name, args] of code.matchAll(declarations)) {
    if (/^(return|else|case|goto|using|throw|delete|namespace|new)$/.test(type)) continue;
    if (args == null) add(entry(name, 'variable', type));
    else add(entry(name, 'function', '(' + args.trim().replace(/^void$/, '').replace(/\s+/g, ' ') + ')'));
  }
  return [...local.values()];
}

const primitives = 'GL_TRIANGLES GL_POLYGON GL_QUADS GL_LINES GL_LINE_LOOP GL_LINE_STRIP GL_POINTS GL_TRIANGLE_FAN GL_TRIANGLE_STRIP GL_QUAD_STRIP';
const flags = 'GL_DEPTH_TEST GL_BLEND GL_LIGHTING GL_LIGHT0 GL_COLOR_MATERIAL GL_NORMALIZE GL_TEXTURE_2D GL_LINE_SMOOTH GL_LINE_STIPPLE GL_CULL_FACE';
const favorites = {
  glBegin:primitives, glClear:'GL_COLOR_BUFFER_BIT GL_DEPTH_BUFFER_BIT GL_STENCIL_BUFFER_BIT',
  glMatrixMode:'GL_PROJECTION GL_MODELVIEW GL_TEXTURE', glEnable:flags, glDisable:flags,
  glShadeModel:'GL_SMOOTH GL_FLAT', glPolygonMode:'GL_FRONT_AND_BACK GL_FRONT GL_BACK GL_LINE GL_FILL GL_POINT',
  glutInitDisplayMode:'GLUT_SINGLE GLUT_DOUBLE GLUT_RGB GLUT_RGBA GLUT_DEPTH GLUT_ALPHA GLUT_STENCIL',
  glutAttachMenu:'GLUT_RIGHT_BUTTON GLUT_MIDDLE_BUTTON GLUT_LEFT_BUTTON',
  glutGet:'GLUT_ELAPSED_TIME GLUT_WINDOW_WIDTH GLUT_WINDOW_HEIGHT'
};
const prioritized = new Map(Object.entries(favorites).map(([fn, values]) =>
  [fn, values.split(' ').map(id => names.get(id)).filter(Boolean)]));

export function matchEntries({prefix, before, parent, isCpp, local}) {
  const query = prefix.toLowerCase();
  let groups;
  if (prefix[0] === '#') groups = [directives];
  else if (/^\s*#\s*include\s*[<"]$/.test(before)) groups = isCpp ? [headers, cppHeaders] : [headers];
  else if (isCpp && /\bstd::$/.test(before)) groups = [namespace, standard];
  else groups = [prioritized.get(parent) || [], local, common, ...(isCpp ? [cpp] : [])];
  const matches = [], seen = new Set();
  for (const group of groups) for (const item of group) {
    if (!item.lower.startsWith(query) || seen.has(item.name)) continue;
    seen.add(item.name);
    if (item.name === prefix && item.kind !== 'function' && item.kind !== 'header' && prefix !== '#include') continue;
    if (item.lower === query) matches.unshift(item);
    else matches.push(item);
  }
  return matches;
}
export function signatureFor(name) {
  const item = names.get(name);
  return item?.kind === 'function' ? item.detail : null;
}
