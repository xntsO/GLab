import {starter} from './programs.js?v=2';

// Keep the graphics starters portable between C11 and C++17.
const scene = `#include <GL/glut.h>

void display(void) {
    glClear(GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT);
    glMatrixMode(GL_MODELVIEW);
    glLoadIdentity();
    gluLookAt(3, 2, 5,  0, 0, 0,  0, 1, 0);

    glColor3f(0.2f, 0.7f, 1.0f);
    glutWireCube(2.0);
    glutSwapBuffers();
}

void reshape(int w, int h) {
    if (w < 1) w = 1;
    if (h < 1) h = 1;
    glViewport(0, 0, w, h);
    glMatrixMode(GL_PROJECTION);
    glLoadIdentity();
    gluPerspective(45.0, (double)w / h, 0.1, 100.0);
    glMatrixMode(GL_MODELVIEW);
}

int main(int argc, char **argv) {
    glutInit(&argc, argv);
    glutInitDisplayMode(GLUT_DOUBLE | GLUT_RGB | GLUT_DEPTH);
    glutInitWindowSize(600, 600);
    glutCreateWindow("3D scene");
    glClearColor(0.07f, 0.09f, 0.14f, 1.0f);
    glEnable(GL_DEPTH_TEST);
    glutReshapeFunc(reshape);
    glutDisplayFunc(display);
    glutMainLoop();
    return 0;
}
`;

const animation = `#include <GL/glut.h>

float angle = 0.0f;

void display(void) {
    glClear(GL_COLOR_BUFFER_BIT);
    glMatrixMode(GL_MODELVIEW);
    glLoadIdentity();
    glRotatef(angle, 0, 0, 1);

    glBegin(GL_TRIANGLES);
        glColor3f(1.0f, 0.4f, 0.36f);
        glVertex2f(0.0f, 0.65f);
        glColor3f(0.35f, 0.53f, 1.0f);
        glVertex2f(-0.56f, -0.325f);
        glColor3f(0.31f, 0.82f, 0.55f);
        glVertex2f(0.56f, -0.325f);
    glEnd();
    glutSwapBuffers();
}

void tick(int value) {
    angle += 1.0f;
    if (angle >= 360.0f) angle -= 360.0f;
    glutPostRedisplay();
    glutTimerFunc(16, tick, 0);
}

int main(int argc, char **argv) {
    glutInit(&argc, argv);
    glutInitDisplayMode(GLUT_DOUBLE | GLUT_RGB);
    glutInitWindowSize(500, 500);
    glutCreateWindow("Animation");
    glClearColor(0.07f, 0.09f, 0.14f, 1.0f);
    glMatrixMode(GL_PROJECTION);
    glLoadIdentity();
    gluOrtho2D(-1, 1, -1, 1);
    glutDisplayFunc(display);
    glutTimerFunc(16, tick, 0);
    glutMainLoop();
    return 0;
}
`;

export function newSource(kind, language) {
  switch (kind) {
    case '2d': return starter;
    case '3d': return scene;
    case 'animation': return animation;
    case 'console': return language === 'c'
      ? '#include <stdio.h>\n\nint main(void) {\n    printf("Hello, world!\\n");\n    return 0;\n}\n'
      : '#include <iostream>\n\nint main() {\n    std::cout << "Hello, world!\\n";\n    return 0;\n}\n';
    case 'blank': return '';
    default: throw new Error('Unknown starter');
  }
}

const kinds = ['2d', '3d', 'animation', 'console'];
export const isStarter = (source, language) => kinds.some(kind => newSource(kind, language) === source);

// The lookup key includes the exact source, language, SDK cache version and
// complete flags. Verify the payload itself before passing it to the sandbox.
export async function readStarter(cacheKey, signal) {
  if (typeof DecompressionStream === 'undefined' || !globalThis.crypto?.subtle) return null;
  const controller = new AbortController();
  const stop = () => controller.abort();
  const timer = setTimeout(stop, 4000);
  signal.addEventListener('abort', stop, {once:true});
  try {
    const get = async file => {
      const response = await fetch(new URL('./prebuilt/' + file, import.meta.url), {signal:controller.signal});
      if (!response.ok) throw new Error('Starter unavailable');
      return response;
    };
    const manifest = await (await get('manifest.json?v=1')).json();
    const digest = manifest[cacheKey];
    if (!/^[a-f0-9]{64}$/.test(digest)) return null;
    const response = await get(digest.slice(0, 20) + '.gz');
    let bytes = new Uint8Array(await response.arrayBuffer());
    // A host may already have decoded the gzip content encoding.
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
      bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    }
    const sha = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    if (Array.from(sha, b => b.toString(16).padStart(2, '0')).join('') !== digest) return null;
    const offset = 4 + new DataView(bytes.buffer).getUint32(0, true);
    if (offset <= 4 || offset + 8 > bytes.length || new DataView(bytes.buffer).getUint32(offset) !== 0x0061736d) return null;
    return [
      {path:'visitor.js', bytes:bytes.subarray(4, offset)},
      {path:'visitor.wasm', bytes:bytes.subarray(offset)}
    ];
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}
