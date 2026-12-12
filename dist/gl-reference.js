// Small, offline examples for the fixed-function OpenGL calls used in this editor.
// Every example is deliberately editable. Callbacks refer to functions in the user's source.
const entries = [
  ['Drawing', 'glBegin(mode)', 'Start a primitive. Place vertices before the matching glEnd().', 'glBegin(GL_TRIANGLES);\n    glVertex2f(100, 100);\n    glVertex2f(400, 100);\n    glVertex2f(250, 400);\nglEnd();'],
  ['Drawing', 'glEnd()', 'Finish the current primitive before changing the matrix.', 'glEnd();'],
  ['Drawing', 'glVertex2f(x, y)', 'Add a 2D point in the current coordinate system between glBegin and glEnd.', 'glVertex2f(100, 150);'],
  ['Drawing', 'glVertex3f(x, y, z)', 'Add a 3D point inside a primitive.', 'glVertex3f(0.0f, 1.0f, 0.0f);'],
  ['Drawing', 'glVertex2i(x, y)', 'Add an integer vertex to the current primitive.', 'glVertex2i(120, 200);'],
  ['Drawing', 'glRectf(x1, y1, x2, y2)', 'Draw a rectangle from opposite corners, outside glBegin and glEnd.', 'glRectf(100, 100, 300, 250);'],
  ['Drawing', 'glLineWidth(width)', 'Set the width in pixels before drawing lines. Wide line support varies by device.', 'glLineWidth(2.0f);'],
  ['Drawing', 'glLineStipple(factor, pattern)', 'Set a repeating pattern for dashed lines. Enable GL_LINE_STIPPLE before use.', 'glEnable(GL_LINE_STIPPLE);\nglLineStipple(1, 0x00FF);'],
  ['Drawing', 'glPointSize(size)', 'Set the size of GL_POINTS in pixels before glBegin.', 'glPointSize(5.0f);'],
  ['Drawing', 'glPolygonMode(face, mode)', 'Use GL_LINE for a wire outline or GL_FILL for a filled polygon.', 'glPolygonMode(GL_FRONT_AND_BACK, GL_LINE);'],
  ['Color', 'glColor3f(red, green, blue)', 'Set the current RGB color using values from 0 to 1, before the affected vertices.', 'glColor3f(1.0f, 0.5f, 0.0f);'],
  ['Color', 'glColor3ub(red, green, blue)', 'Set an RGB color with byte values from 0 to 255.', 'glColor3ub(255, 128, 0);'],
  ['Color', 'glColor4f(red, green, blue, alpha)', 'An alpha below 1 gives transparency when blending is configured.', 'glColor4f(0.2f, 0.6f, 1.0f, 0.5f);'],
  ['Color', 'glBlendFunc(source, destination)', 'Enable alpha blending before drawing translucent geometry.', 'glEnable(GL_BLEND);\nglBlendFunc(GL_SRC_ALPHA, GL_ONE_MINUS_SRC_ALPHA);'],
  ['Color', 'glClearColor(red, green, blue, alpha)', 'Set the background color. glClear applies it to the window.', 'glClearColor(1.0f, 1.0f, 1.0f, 1.0f);'],
  ['Color', 'glClear(mask)', 'Clear the buffers at the start of a frame. Include the depth bit with depth testing.', 'glClear(GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT);'],
  ['Transform', 'glTranslatef(x, y, z)', 'Move the object. Place matrix changes outside glBegin and glEnd.', 'glTranslatef(50.0f, 25.0f, 0.0f);'],
  ['Transform', 'glRotatef(angle, x, y, z)', 'Rotate in degrees around an axis. Use the Z axis for a 2D rotation around the origin.', 'glRotatef(45.0f, 0.0f, 0.0f, 1.0f);'],
  ['Transform', 'glScalef(x, y, z)', 'Scale each axis. Keep Z at 1 for a 2D shape.', 'glScalef(1.5f, 1.5f, 1.0f);'],
  ['Transform', 'glPushMatrix()', 'Save the current matrix to isolate local transforms. Pair with glPopMatrix.', 'glPushMatrix();\n    // Transform and draw one object here.\nglPopMatrix();'],
  ['Transform', 'glPopMatrix()', 'Restore the last saved matrix on this stack.', 'glPopMatrix();'],
  ['Transform', 'glMatrixMode(mode)', 'Choose the projection or model-view stack before loading or changing a matrix.', 'glMatrixMode(GL_MODELVIEW);'],
  ['Transform', 'glLoadIdentity()', 'Reset only the selected matrix to the identity.', 'glLoadIdentity();'],
  ['Camera', 'gluOrtho2D(left, right, bottom, top)', 'Set 2D bounds on the projection matrix. The example places the origin at the bottom left.', 'glMatrixMode(GL_PROJECTION);\nglLoadIdentity();\ngluOrtho2D(0, 500, 0, 500);\nglMatrixMode(GL_MODELVIEW);\nglLoadIdentity();'],
  ['Camera', 'glOrtho(left, right, bottom, top, near, far)', 'Define an orthographic projection without perspective shrinkage.', 'glOrtho(-2, 2, -2, 2, -10, 10);'],
  ['Camera', 'gluPerspective(fovY, aspect, near, far)', 'Set a perspective projection. Use a positive near distance and an aspect ratio of width divided by height.', 'gluPerspective(45.0, 1.0, 0.1, 100.0);'],
  ['Camera', 'gluLookAt(eyeX, eyeY, eyeZ, centerX, centerY, centerZ, upX, upY, upZ)', 'Position the camera, point it at the center, then specify the up direction. Use the model-view matrix.', 'gluLookAt(3, 2, 5,  0, 0, 0,  0, 1, 0);'],
  ['Camera', 'glViewport(x, y, width, height)', 'Set the window area in pixels. In a reshape callback, use the new window dimensions.', 'glViewport(0, 0, 500, 500);'],
  ['State', 'glEnable(capability)', 'Turn on a feature. Depth testing also needs GLUT_DEPTH and a cleared depth buffer.', 'glEnable(GL_DEPTH_TEST);'],
  ['State', 'glDisable(capability)', 'Turn off a feature outside glBegin and glEnd.', 'glDisable(GL_LIGHTING);'],
  ['Lighting', 'glNormal3f(x, y, z)', 'Set a surface normal for the following vertices. This example points toward positive Z.', 'glNormal3f(0, 0, 1);'],
  ['Lighting', 'glLightfv(light, property, values)', 'Set a light property. The fourth position component is 1 for a point and 0 for a direction.', 'GLfloat position[] = {2, 3, 4, 1};\nglEnable(GL_LIGHTING);\nglEnable(GL_LIGHT0);\nglLightfv(GL_LIGHT0, GL_POSITION, position);'],
  ['Lighting', 'glMaterialfv(face, property, values)', 'Set the material color used by lighting. The four values are red, green, blue and alpha.', 'GLfloat diffuse[] = {0.2f, 0.6f, 1.0f, 1.0f};\nglMaterialfv(GL_FRONT_AND_BACK, GL_DIFFUSE, diffuse);'],
  ['Lighting', 'glMaterialf(face, property, value)', 'Shininess ranges from 0 to 128. Larger values produce tighter highlights.', 'glMaterialf(GL_FRONT_AND_BACK, GL_SHININESS, 64.0f);'],
  ['Lighting', 'glShadeModel(mode)', 'Choose smooth interpolation or a flat color for each face.', 'glShadeModel(GL_SMOOTH);'],
  ['Shapes', 'glutSolidCube(size)', 'Draw a solid cube centered on the origin.', 'glutSolidCube(1.0);'],
  ['Shapes', 'glutSolidSphere(radius, slices, stacks)', 'Draw a solid sphere. More slices and stacks produce a finer mesh.', 'glutSolidSphere(1.0, 32, 24);'],
  ['Shapes', 'glutSolidTeapot(size)', 'Draw the GLUT teapot at the current origin.', 'glutSolidTeapot(1.0);'],
  ['Shapes', 'glutSolidCone(base, height, slices, stacks)', 'Draw a cone along positive Z with its base at the origin.', 'glutSolidCone(0.5, 1.0, 32, 8);'],
  ['Shapes', 'glutSolidTorus(innerRadius, outerRadius, sides, rings)', 'Draw a torus using the tube radius and the distance to its center line.', 'glutSolidTorus(0.2, 0.8, 24, 36);'],
  ['Shapes', 'gluDisk(quadric, innerRadius, outerRadius, slices, loops)', 'Draw a flat circle or ring in the XY plane. Release the quadric after use.', 'GLUquadric *disk = gluNewQuadric();\ngluDisk(disk, 0.0, 1.0, 48, 1);\ngluDeleteQuadric(disk);'],
  ['Window', 'glutInit(&argc, argv)', 'Initialize GLUT before creating a window. Use main with argc and argv parameters.', 'glutInit(&argc, argv);'],
  ['Window', 'glutInitDisplayMode(mode)', 'Set buffers before creating the window. Pair double buffering with glutSwapBuffers.', 'glutInitDisplayMode(GLUT_DOUBLE | GLUT_RGB | GLUT_DEPTH);'],
  ['Window', 'glutInitWindowSize(width, height)', 'Choose a size in pixels before creating the GLUT window.', 'glutInitWindowSize(500, 500);'],
  ['Window', 'glutCreateWindow(title)', 'Create the graphics window before calling OpenGL functions.', 'glutCreateWindow("My program");'],
  ['Window', 'glutMainLoop()', 'Enter the event loop after registering callbacks. Return from each callback to keep the page responsive.', 'glutMainLoop();'],
  ['Window', 'glFlush()', 'Submit drawing commands at the end of a single-buffered display callback.', 'glFlush();'],
  ['Window', 'glutSwapBuffers()', 'Show a completed frame in double-buffered mode.', 'glutSwapBuffers();'],
  ['Callbacks', 'glutDisplayFunc(display)', 'Register a drawing function with the signature void display(void).', 'glutDisplayFunc(display);'],
  ['Callbacks', 'glutReshapeFunc(reshape)', 'Register void reshape(int width, int height) to update the viewport and projection.', 'glutReshapeFunc(reshape);'],
  ['Callbacks', 'glutKeyboardFunc(keyboard)', 'Register void keyboard(unsigned char key, int x, int y) for ordinary keys.', 'glutKeyboardFunc(keyboard);'],
  ['Callbacks', 'glutSpecialFunc(special)', 'Register void special(int key, int x, int y) for arrow keys and function keys.', 'glutSpecialFunc(special);'],
  ['Callbacks', 'glutMouseFunc(mouse)', 'Register void mouse(int button, int state, int x, int y). Mouse coordinates start at the top left.', 'glutMouseFunc(mouse);'],
  ['Callbacks', 'glutMotionFunc(motion)', 'Register void motion(int x, int y) for mouse dragging.', 'glutMotionFunc(motion);'],
  ['Callbacks', 'glutTimerFunc(milliseconds, timer, value)', 'Call void timer(int value) once. Schedule the next tick inside the timer for animation.', 'glutTimerFunc(16, timer, 0);'],
  ['Callbacks', 'glutPostRedisplay()', 'Request a new frame after changing the scene or handling input.', 'glutPostRedisplay();'],
  ['Text', 'glRasterPos2f(x, y)', 'Set the starting position for bitmap text inside the visible area.', 'glRasterPos2f(10, 20);'],
  ['Text', 'glutBitmapCharacter(font, character)', 'Draw one character at the current raster position.', "glutBitmapCharacter(GLUT_BITMAP_HELVETICA_18, 'A');"]
];

for (const [group, signature, note, sample] of [...entries]) {
  if (signature.startsWith('glutSolid')) {
    entries.push([group, signature.replace('Solid', 'Wire'), note.replace(/Draw (a solid |a |the )/, 'Draw a wireframe '), sample.replace('Solid', 'Wire')]);
  }
}
for (const [name, note] of [
  ['GL_POINTS', 'One point per vertex.'],
  ['GL_LINES', 'A separate line segment for each pair of vertices.'],
  ['GL_LINE_STRIP', 'Connect each vertex to the next one.'],
  ['GL_LINE_LOOP', 'Connect the last vertex back to the first.'],
  ['GL_TRIANGLES', 'One triangle per group of three vertices.'],
  ['GL_TRIANGLE_STRIP', 'Each vertex after the first two forms another triangle.'],
  ['GL_TRIANGLE_FAN', 'A fan of triangles sharing the first vertex.'],
  ['GL_QUADS', 'One quadrilateral per group of four vertices.'],
  ['GL_POLYGON', 'One simple, convex polygon.']
]) entries.push(['Primitives', name, note, 'glBegin(' + name + ');\n    // Add vertices here.\nglEnd();']);

export const reference = entries.map(([group, signature, note, sample]) => ({
  name: signature.split('(')[0], group, signature, note, sample,
  search: [group, signature, note, sample].join(' ').toLowerCase()
}));

// A single insertion, deletion, substitution or adjacent transposition.
function closeSpelling(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  if (a.length > b.length) return closeSpelling(b, a);
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length !== b.length) return a.slice(i) === b.slice(i + 1);
  return a.slice(i + 1) === b.slice(i + 1) ||
    (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}
export function similarName(name) {
  const input = name.toLowerCase();
  const exact = reference.find(entry => entry.name.toLowerCase() === input);
  if (exact) return exact.name === name ? null : exact.name;
  const choices = reference.filter(entry => closeSpelling(input, entry.name.toLowerCase()));
  return choices.length === 1 ? choices[0].name : null;
}
