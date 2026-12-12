const directory = '/working/gl-lab-compat';
const cacheQuery = '?v=5';
const sources = ['legacy-gl.c', 'quadrics.c', 'freeglut_geometry.c', 'freeglut_teapot.c', 'freeglut_font.c', 'freeglut_font_data.c', 'freeglut_stroke_mono_roman.c', 'freeglut_stroke_roman.c', 'freeglut_glutfont_definitions.c'];
const runtimeResources = ['GL/freeglut.h', 'GL/glut.h', 'GL/orbit.h', 'library-menus.js', 'library-input.js'];
const buildHeaders = ['freeglut_teapot_data.h', 'freeglut_internal.h'];
const archiveMagic = [33, 60, 97, 114, 99, 104, 62, 10]; // !<arch>\n
let cachedLegacyGLFiles;
export const legacyGLLinkArguments = [
  '-I' + directory, directory + '/libGLLabCompat.a',
  '--js-library', directory + '/library-menus.js',
  '--js-library', directory + '/library-input.js',
  '-sDEFAULT_LIBRARY_FUNCS_TO_INCLUDE=["$GLLabMenus"]',
  '-Wl,--wrap=glutCreateWindow', '-Wl,--wrap=glfwMakeContextCurrent',
  '-Wl,--wrap=glfwSwapBuffers',
  '-Wl,--wrap=glfwCreateWindow', '-Wl,--wrap=glfwSetWindowTitle',
  '-Wl,--wrap=glutMainLoop', '-Wl,--wrap=glutSwapBuffers', '-Wl,--wrap=emscripten_cancel_main_loop', '-sUSE_GLFW=3'
];
async function fetchTextResource(name, signal) {
  const response = await fetch(new URL('./compat/' + name + cacheQuery, import.meta.url), {signal});
  if (!response.ok) throw new Error('Cannot load GL Lab graphics support: ' + name);
  // Keep compiler inputs identical on LF deployments and CRLF checkouts.
  return {path: directory + '/' + name, content: (await response.text()).replace(/\r\n?/g, '\n')};
}
async function fetchPrebuiltArchive(signal) {
  try {
    const response = await fetch(new URL('./compat/libGLLabCompat.a' + cacheQuery, import.meta.url), {signal});
    if (!response.ok) return null;
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length < archiveMagic.length || !archiveMagic.every((byte, index) => bytes[index] === byte)) return null;
    return bytes;
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}
export async function installLegacyGL(compiler, {signal,onProgress=()=>{}}={}) {
  if (cachedLegacyGLFiles) {
    signal?.throwIfAborted();
    onProgress('Installing graphics libraries…');
    await compiler.writeFiles(cachedLegacyGLFiles);
    return;
  }
  onProgress('Loading graphics libraries…');
  const [archive, ...runtimeFiles] = await Promise.all([
    fetchPrebuiltArchive(signal),
    ...runtimeResources.map(name => fetchTextResource(name, signal))
  ]);
  signal?.throwIfAborted();
  if (archive) {
    const files = [...runtimeFiles, {path: directory + '/libGLLabCompat.a', bytes: archive}];
    cachedLegacyGLFiles = files;
    onProgress('Installing graphics libraries…');
    await compiler.writeFiles(files);
    return;
  }
  // Fallback: compile the support library from C sources if the prebuilt archive is unavailable.
  const buildFiles = await Promise.all([...sources, ...buildHeaders].map(name => fetchTextResource(name, signal)));
  signal?.throwIfAborted();
  await compiler.writeFiles([...runtimeFiles, ...buildFiles]);
  // em++ treats .c inputs as C++. Compile the support library with emcc once so
  // its ABI is identical for C and C++ visitor programs.
  const objects=[];
  for (const [index,name] of sources.entries()) {
    signal?.throwIfAborted();
    onProgress(`Preparing graphics libraries ${index+1}/${sources.length}.`);
    const object=directory + '/' + name.replace(/\.c$/, '.o');
    const result=await compiler.runCommand(['emcc',directory+'/'+name,'-c','-O1','-std=gnu11','-DTARGET_HOST_POSIX_X11=1','-I/working/gl4es/include','-I'+directory,'-o',object]);
    if(result.exitCode!==0)throw new Error('Cannot compile GL Lab graphics support: '+[...result.stdout,...result.stderr].join('\n'));
    objects.push(object);
  }
  const archiveResult=await compiler.runCommand(['emar','rcs',directory+'/libGLLabCompat.a',...objects]);
  if(archiveResult.exitCode!==0)throw new Error('Cannot link GL Lab graphics support: '+[...archiveResult.stdout,...archiveResult.stderr].join('\n'));
}
