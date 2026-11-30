import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export function makeStep(dimensions = [10, 20, 30], millimetres = true) {
  if (dimensions.length !== 3 || dimensions.some(value => !Number.isFinite(value) || value <= 0)) throw new Error('Invalid fixture dimensions');
  const lines = [], add = value => { lines.push(`#${lines.length + 1}=${value};`); return `#${lines.length}`; };
  const app = add("APPLICATION_CONTEXT('automotive design')");
  add(`APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000,${app})`);
  const context = add(`PRODUCT_CONTEXT('',${app},'mechanical')`);
  const product = add(`PRODUCT('fixture-block','Calibration block','Original CADmium test geometry',(${context}))`);
  const formation = add(`PRODUCT_DEFINITION_FORMATION('','',${product})`);
  const definitionContext = add(`PRODUCT_DEFINITION_CONTEXT('part definition',${app},'design')`);
  const definition = add(`PRODUCT_DEFINITION('design','',${formation},${definitionContext})`);
  const shape = add(`PRODUCT_DEFINITION_SHAPE('','',${definition})`);
  const unit = add(`(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(${millimetres ? '.MILLI.' : '$'},.METRE.))`);
  const angle = add('(NAMED_UNIT(*) PLANE_ANGLE_UNIT() SI_UNIT($,.RADIAN.))');
  const solidAngle = add('(NAMED_UNIT(*) SI_UNIT($,.STERADIAN.) SOLID_ANGLE_UNIT())');
  const uncertainty = add(`UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-7),${unit},'distance_accuracy_value','')`);
  const geometryContext = add(`(GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((${uncertainty})) GLOBAL_UNIT_ASSIGNED_CONTEXT((${unit},${angle},${solidAngle})) REPRESENTATION_CONTEXT('',''))`);
  const [x, y, z] = dimensions;
  const vertices = [[0, 0, 0], [x, 0, 0], [x, y, 0], [0, y, 0], [0, 0, z], [x, 0, z], [x, y, z], [0, y, z]];
  const real = value => Number.isInteger(value) ? `${value}.` : String(value);
  const points = vertices.map(point => add(`CARTESIAN_POINT('',(${point.map(real).join(',')}))`));
  const faces = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]].map(indices => {
    const loop = add(`POLY_LOOP('',(${indices.map(index => points[index]).join(',')}))`);
    const bound = add(`FACE_OUTER_BOUND('',${loop},.T.)`);
    const a = vertices[indices[0]], b = vertices[indices[1]], c = vertices[indices[2]];
    const u = b.map((value, axis) => value - a[axis]), v = c.map((value, axis) => value - a[axis]);
    const normal = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const direction = add(`DIRECTION('',(${normal.map(real).join(',')}))`);
    const reference = add(`DIRECTION('',(${u.map(real).join(',')}))`);
    const placement = add(`AXIS2_PLACEMENT_3D('',${points[indices[0]]},${direction},${reference})`);
    const plane = add(`PLANE('',${placement})`);
    return add(`FACE_SURFACE('',(${bound}),${plane},.T.)`);
  });
  const shell = add(`CLOSED_SHELL('',(${faces.join(',')}))`);
  const body = add(`FACETED_BREP('Calibration block',${shell})`);
  const representation = add(`FACETED_BREP_SHAPE_REPRESENTATION('Calibration block',(${body}),${geometryContext})`);
  add(`SHAPE_DEFINITION_REPRESENTATION(${shape},${representation})`);
  return ["ISO-10303-21;", 'HEADER;', "FILE_DESCRIPTION(('Original six-face cuboid fixture, no third-party CAD'),'2;1');",
    "FILE_NAME('block.step','2000-01-01T00:00:00',('CADmium'),('CADmium'),'fixture generator','CADmium','');",
    "FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));", 'ENDSEC;', 'DATA;', ...lines, 'ENDSEC;', 'END-ISO-10303-21;', ''].join('\n');
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const filename = new URL('./block.step', import.meta.url), contents = makeStep();
  try { await writeFile(filename, contents, { flag: 'wx' }); } catch (error) {
    if (error.code !== 'EEXIST' || await readFile(filename, 'utf8') !== contents) throw error;
  }
}
