module.exports = function (api) {
    api.cache(false);
    return {
        sourceMaps: true,
        presets: [
            ['@babel/preset-env', { targets: { node: '20' } }]
        ],
        ignore: [/\/node_modules/],
        plugins: [
            ['@babel/plugin-proposal-decorators', { legacy: true }]
        ]
    };
};
