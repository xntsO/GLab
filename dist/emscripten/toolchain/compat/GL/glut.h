#ifndef GL_LAB_GLUT_H
#define GL_LAB_GLUT_H
#include_next <GL/glut.h>

#ifndef GLUT_ACTION_EXIT
#define GLUT_ACTION_EXIT                 0
#define GLUT_ACTION_GLUTMAINLOOP_RETURNS 1
#define GLUT_ACTION_CONTINUE_EXECUTION   2
#endif
#ifndef GLUT_ACTION_ON_WINDOW_CLOSE
#define GLUT_ACTION_ON_WINDOW_CLOSE      0x01F9
#endif
#ifndef GLUT_INIT_STATE
#define GLUT_INIT_STATE                  0x007C
#endif
#ifndef GLUT_INIT_MAJOR_VERSION
#define GLUT_INIT_MAJOR_VERSION          0x0200
#define GLUT_INIT_MINOR_VERSION          0x0201
#define GLUT_INIT_FLAGS                  0x0202
#define GLUT_INIT_PROFILE                0x0203
#endif
#ifndef GLUT_DEBUG
#define GLUT_DEBUG                       0x0001
#define GLUT_FORWARD_COMPATIBLE          0x0002
#endif
#ifndef GLUT_CORE_PROFILE
#define GLUT_CORE_PROFILE                0x0001
#define GLUT_COMPATIBILITY_PROFILE       0x0002
#endif

#ifdef __cplusplus
extern "C" {
#endif
void glutLeaveMainLoop(void);
void glutMainLoopEvent(void);
void glutSetOption(GLenum option, int value);
void glutCloseFunc(void (*callback)(void));
void glutWMCloseFunc(void (*callback)(void));
void glutLeaveFullScreen(void);
void glutFullScreenToggle(void);
void glutInitContextVersion(int majorVersion, int minorVersion);
void glutInitContextProfile(int profile);
void glutInitContextFlags(int flags);
void *glutGetProcAddress(const char *procName);
void glutSetWindowData(void *data);
void *glutGetWindowData(void);
void glutMouseWheelFunc(void (*callback)(int wheel, int direction, int x, int y));
void glutBitmapString(void *font, const unsigned char *text);
int glutBitmapHeight(void *font);
void glutStrokeString(void *font, const unsigned char *text);
GLfloat glutStrokeHeight(void *font);
void glutSolidCylinder(GLdouble radius, GLdouble height, GLint slices, GLint stacks);
void glutWireCylinder(GLdouble radius, GLdouble height, GLint slices, GLint stacks);
void glutWireRhombicDodecahedron(void);
void glutSolidRhombicDodecahedron(void);
void glutWireSierpinskiSponge(int num_levels, GLdouble offset[3], GLdouble scale);
void glutSolidSierpinskiSponge(int num_levels, GLdouble offset[3], GLdouble scale);
#ifdef __cplusplus
}
#endif
#endif
