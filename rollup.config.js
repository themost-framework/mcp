import { babel } from '@rollup/plugin-babel';
import dts from 'rollup-plugin-dts';
const pkg = require('./package.json');
const external = Object.keys(pkg.dependencies)
    .concat(Object.keys(pkg.peerDependencies), 'express', 'http', 'async_hooks');

export default [
    {
        input: 'src/index.js',
        output: [
            { file: 'dist/index.cjs.js', format: 'cjs', sourcemap: true },
            { file: 'dist/index.esm.js', format: 'esm', sourcemap: true }
        ],
        external,
        plugins: [babel({ babelHelpers: 'bundled' })]
    },
    {
        input: 'src/index.d.ts',
        output: [{ file: 'dist/index.d.ts', format: 'es' }],
        external,
        plugins: [dts()]
    }
];
