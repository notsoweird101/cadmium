/* OpenCascade stays in a classic worker. WASM is served locally, never from a CDN. */
importScripts('/occt/occt-import-js.js');
let engine;
self.onmessage = async ({ data }) => {
  try {
    self.postMessage({ type: 'progress', stage: 'Starting OpenCascade', progress: 12 });
    engine ??= await occtimportjs({ locateFile: path => `/occt/${path}` });
    self.postMessage({ type: 'progress', stage: 'Tessellating CAD surfaces', progress: 25 });
    const bytes = new Uint8Array(data.buffer);
    const params = { linearUnit: 'millimeter', linearDeflectionType: 'bounding_box_ratio', linearDeflection: .001, angularDeflection: .35 };
    const result = ['STEP', 'STP'].includes(data.ext) ? engine.ReadStepFile(bytes, params) : ['IGES', 'IGS'].includes(data.ext) ? engine.ReadIgesFile(bytes, params) : engine.ReadBrepFile(bytes, params);
    if (!result.success || !result.meshes?.length) throw new Error('OpenCascade could not find a valid solid in this file. Re-export it as STEP AP214/AP242 or STL and try again.');
    self.postMessage({ type: 'result', result });
  } catch (error) { self.postMessage({ type: 'error', message: error.message || 'CAD conversion failed.' }); }
};