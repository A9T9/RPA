var webpack = require('webpack');
var fs   = require('fs');
var path = require('path');
var CopyWebpackPlugin = require('copy-webpack-plugin')
const { CleanWebpackPlugin } = require('clean-webpack-plugin');
var ZipPlugin = require('zip-webpack-plugin')
var HtmlWebpackPlugin = require('html-webpack-plugin')
var BrowserExtensionWebpackPlugin = require('./build/browser_extension_webpack_plugin')
var manifestJson = require('./extension/manifest.json')
const BundleAnalyzerPlugin = require('webpack-bundle-analyzer').BundleAnalyzerPlugin;

var distDir = (function () {
  switch (process.env.BROWSER) {
    case 'firefox':   return 'dist_ff'
    default:          return 'dist'
  }
})()

// Identify the Firefox build by add-on ID: the store add-on ID unless
// FIREFOX_ADDON_ID names another, which a separately signed build needs since
// addons.mozilla.org signs only IDs its account owns. The dev-browser check
// (FIREFOX_ADDON_ID in detect.ts) treats the resolved ID as a regular install.
var firefoxAddonId = (function () {
  var override = process.env.FIREFOX_ADDON_ID
  var addonId
  if (override === undefined) {
    addonId = 'kantu@a9t9.com'
  } else if (override === '') {
    throw new Error('FIREFOX_ADDON_ID is set but empty: unset it to build with the store add-on ID, or set it to an add-on ID')
  } else {
    addonId = override
  }
  return addonId
})()

// Resolve the @macro-agent-prompt alias at build time: the full prompt when
// its private file is present, the basic prompt otherwise. PUBLIC_BUILD=1
// forces the basic prompt so store releases match the open-source copy.
var macroAgentDir = path.join(__dirname, 'src', 'services', 'ai', 'macro_agent')
var macroAgentPromptFull = path.join(macroAgentDir, 'prompt_full.PRIVATE.ts')
var macroAgentPromptPath = (process.env.PUBLIC_BUILD !== '1' && fs.existsSync(macroAgentPromptFull))
  ? macroAgentPromptFull
  : path.join(macroAgentDir, 'prompt_basic.ts')

// In production builds (the `build`/`build-ff` scripts set NODE_ENV=production)
// strip console.log/info/debug to cut noise and avoid leaking data. Keep
// console.error/warn. Dev builds (`start`) keep all logging.
var isProd = process.env.NODE_ENV === 'production'
// Base plugins mirror what .babelrc declared; kept inline so babel-loader is
// self-contained (babelrc:false below) and option merging stays deterministic.
var basePlugins = ['@babel/plugin-transform-modules-commonjs']
// In production builds strip console.log/info/debug (keep error/warn) to cut
// noise and avoid leaking data. Dev builds (`start`) keep all logging.
var babelPlugins = isProd
  ? basePlugins.concat([['transform-remove-console', { exclude: ['error', 'warn'] }]])
  : basePlugins

module.exports = {
  entry: {
    popup:            './src/index.js',
    csv_editor:       './src/csv_editor.js',
    vision_editor:    './src/vision_editor/index.tsx',
    desktop_screenshot_editor: './src/desktop_screenshot_editor/index.tsx',
    options:          './src/settings/index.tsx',
    content_script:   './src/ext/content_script/index.js',
    inject:           './src/ext/inject.js',
    bg:               './src/ext/bg.js'
  },
  output: {
    path: path.join(__dirname, distDir),
    filename: '[name].js'
  },
  optimization: {
    minimizer: [],
    splitChunks: {
      automaticNameDelimiter: '_',
      chunks: chunk => ['content_script', 'inject', 'bg'].indexOf(chunk.name) === -1,
      cacheGroups: {
        reactVendors: {
          name: 'react-essentials',
          test: /[\\/]node_modules[\\/](react|react-dom)[\\/]/,
          priority: -10
        }
      }
    }
  },
  module: {
    rules: [
      {
        test: /\.(ts|tsx)$/, // Handle TypeScript files
        exclude: /(node_modules|bower_components)/,
        use: {
          loader: 'babel-loader',
          options: {
            babelrc: false,
            configFile: false,
            presets: ['@babel/preset-env', '@babel/preset-react', '@babel/preset-typescript'],
            plugins: babelPlugins
          }
        }
      },
      {
        test: /\.(js|jsx)$/, // Handle JavaScript files
        exclude: /(node_modules|bower_components)/,
        use: {
          loader: 'babel-loader',
          options: {
            babelrc: false,
            configFile: false,
            presets: ['@babel/preset-env', '@babel/preset-react'],
            plugins: babelPlugins
          }
        }
      },
      {
        test: /\.scss$/,
        use: [
          "style-loader",
          "css-loader",
          "postcss-loader",
          {
            loader: "sass-loader",
            options: { implementation: require("sass") },
          },
        ],
      },
      {
        test: /\.css$/,
        use: [
          {
            loader: 'style-loader',
            options: {
              // insertAt: 'top'
            }
          },
          'css-loader',
          'postcss-loader'
        ]
      },
      {
        test: /\.svg$/,
        loader: 'svg-react-loader',
        exclude: /(node_modules|bower_components)/
      }
    ]
  },
  resolve: {
    extensions: ['.tsx', '.ts', '.js', '.json'],
    alias: {
      // resolve remend as a directory through its `module` field: its exports
      // map declares only an `import` condition, and the commonjs transform
      // above turns every import into a `require` that condition never meets
      'remend$': path.join(__dirname, 'node_modules', 'remend'),
      '@': path.join(__dirname, 'src'),
      '$': __dirname,
      '@macro-agent-prompt': macroAgentPromptPath
    },
    fallback: {
      buffer: require.resolve('buffer'),
      stream: require.resolve('stream-browserify'),
      'process/browser': require.resolve('process/browser')
    }
  },
  plugins: [
    // new BundleAnalyzerPlugin(), // uncomment and run build to see bundle size
    new webpack.ProvidePlugin({
      process: 'process/browser'
    }),
    new webpack.ProvidePlugin({
      Buffer: ['buffer', 'Buffer']
    }),
    new CleanWebpackPlugin(),
    new CopyWebpackPlugin({
      patterns: [
        { 
          from: 'extension', 
          globOptions: {
            ignore: ['**/*.html', '**/manifest.json']
          },
        },
      ],
    }),
    new HtmlWebpackPlugin({
      chunks: ['popup'],
      template: './extension/popup.html',
      filename: 'popup.html'
    }),
    new HtmlWebpackPlugin({
      chunks: ['popup'],
      template: './extension/sidepanel.html',
      filename: 'sidepanel.html'
    }),
    new HtmlWebpackPlugin({
      chunks: ['csv_editor'],
      template: './extension/csv_editor.html',
      filename: 'csv_editor.html'
    }),
    new HtmlWebpackPlugin({
      chunks: ['vision_editor'],
      template: './extension/vision_editor.html',
      filename: 'vision_editor.html'
    }),
    new HtmlWebpackPlugin({
      chunks: ['desktop_screenshot_editor'],
      template: './extension/desktop_screenshot_editor.html',
      filename: 'desktop_screenshot_editor.html'
    }),
    new HtmlWebpackPlugin({
      chunks: ['options'],
      template: './extension/options.html',
      filename: 'options.html'
    }),
    new BrowserExtensionWebpackPlugin({
      backgroundEntry: 'bg',
      backgroundFileName: 'background.js',
      createManifestJson: ({ getFilesForEntryPoint }) => {
        if (process.env.BROWSER === 'firefox') {
          // remove these permissions from firefox because 
          // either because they are unavailable in firefox
          // or they create issues
          manifestJson['permissions'] = manifestJson['permissions'].filter(p => {
            return [
             'debugger', 'webNavigation', 'management', 'downloads.ui', 'sidePanel'
            ].indexOf(p) === -1
          })

          manifestJson['browser_specific_settings'] = {
            gecko: {
              id: firefoxAddonId,
              strict_min_version: '115.0'			
            }
          }

          if (manifestJson['options_page']) {
            manifestJson['options_ui'] = {
              page: manifestJson['options_page']
            }
          }

          if (manifestJson['background']['service_worker']) {
            manifestJson['background']['scripts'] = [ manifestJson['background']['service_worker'] ]
            delete manifestJson['background']['service_worker']
          }

          if (manifestJson['side_panel']) {
            manifestJson['sidebar_action'] = {
              default_title: '__MSG_name__',
              default_panel: manifestJson['side_panel']['default_path'],
              default_icon: manifestJson['icons']['128'],
              open_at_install: false
            }
            delete manifestJson['side_panel']
          }

          delete manifestJson['offline_enabled']
          delete manifestJson['options_page']    
              
        }

        manifestJson['content_scripts'][0]['js']  = getFilesForEntryPoint('content_script')

        return manifestJson
      }
    }),
    new webpack.DefinePlugin({
      'PREINSTALL_CSV_LIST': (function () {
        return JSON.stringify(
          fs.readdirSync(path.join('extension', 'preinstall', 'csv'))
          .map(fileName => `preinstall/csv/${fileName}`)
        )
      })(),
      'PREINSTALL_VISION_LIST': (function () {
        return JSON.stringify(
          fs.readdirSync(path.join('extension', 'preinstall', 'vision'))
          .map(fileName => `preinstall/vision/${fileName}`)
        )
      })(),
      'FIREFOX_ADDON_ID': JSON.stringify(firefoxAddonId)
    })
  ],
  devtool: 'inline-source-map'
};

if (process.env.BROWSER !== 'firefox') { 
  // idb.filesystem.js cannot be used (nor needed) in service worker in Chrome or Edge
  module.exports.plugins = (module.exports.plugins || []).concat([
      new webpack.NormalModuleReplacementPlugin(
      /idb.filesystem.js/,
      './empty_module.js'
    )
  ])
}

if (process.env.NODE_ENV === 'production') {
  delete module.exports.devtool

  // Note: Firefox AMO doesn't allow file size larger than 4mb, so have to minimize it
  // For Chrome, minified code runs slower than before, so keep it as not minified
  if (process.env.BROWSER === 'firefox') {
    delete module.exports.optimization.minimizer
  }

  module.exports.plugins = (module.exports.plugins || []).concat([
    new webpack.DefinePlugin({
      'process.env': {
        NODE_ENV: '"production"'
      }
    }),
    new webpack.LoaderOptionsPlugin({
      minimize: true
    }),
    new ZipPlugin({
      path: '..',
      filename: `${process.env.BROWSER || 'unknown'}_ext.zip`
    })
  ])
}
