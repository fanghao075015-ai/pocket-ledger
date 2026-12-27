const path = require('path');
const HtmlWebpackPlugin = require('html-webpack-plugin');
const MiniCssExtractPlugin = require('mini-css-extract-plugin');
const CssMinimizerPlugin = require('css-minimizer-webpack-plugin');

module.exports = (env, argv) => {
  const isDev = argv.mode !== 'production';

  return {
    mode: isDev ? 'development' : 'production',
    entry: './src/index.tsx',
    output: {
      path: path.resolve(__dirname, 'dist'),
      // 生产环境按 chunk 命名：runtime / vendor / main 各自独立，便于确认哪部分变了、也便于回退
      filename: isDev ? 'bundle.js' : '[name].[contenthash:8].js',
      chunkFilename: isDev ? '[name].bundle.js' : '[name].[contenthash:8].js',
      publicPath: 'auto'
    },
    module: {
      rules: [
        {
          test: /\.mjs$/,
          include: /node_modules/,
          type: 'javascript/auto',
          resolve: {
            fullySpecified: false,
          },
        },
        {
          test: /\.(ts|tsx|js|jsx)$/,
          exclude: /node_modules/,
          use: {
            loader: 'babel-loader',
            options: {
              presets: [
                [
                  '@babel/preset-react',
                  {
                    runtime: 'automatic',
                    development: isDev
                  }
                ],
                '@babel/preset-env',
                '@babel/preset-typescript'
              ]
            }
          }
        },
        {
          test: /\.css$/,
          use: [
            // 生产环境把 CSS 抽成独立文件：样式由浏览器直接解析，不必等 JS 执行完再注入，
            // 首屏能和 HTML 并行到达；同时减小主 bundle。开发环境仍用 style-loader 以支持热更新。
            isDev ? 'style-loader' : MiniCssExtractPlugin.loader,
            'css-loader',
            'postcss-loader'
          ]
        },
        {
          test: /\.(png|jpe?g|gif|webp|ico|svg)$/i,
          type: 'asset',
          parser: { dataUrlCondition: { maxSize: 8 * 1024 } }
        },
        {
          test: /\.(woff2?|eot|ttf|otf)$/i,
          type: 'asset/resource'
        },
        {
          // 兜底规则：PDF、文档、音视频等所有其他文件一律输出为独立资源文件
          exclude: /\.(js|jsx|ts|tsx|mjs|css|json|html)$/i,
          type: 'asset/resource'
        }
      ]
    },
    resolve: {
      extensions: ['.mjs', '.ts', '.tsx', '.js', '.jsx']
    },
    devServer: {
      port: 3266,
      allowedHosts: 'all',
      static: {
        directory: path.resolve(__dirname, 'public'),
        publicPath: '/'
      },
      // ResizeObserver loop 是浏览器在「同一投递周期内尺寸变化超过迭代上限」时抛的
      // 良性告警（官方已明确可忽略），不会中断渲染。dev-server 默认把任何 window error
      // 都当成致命错误弹全屏红框，因此单独屏蔽这一条；其余错误照常弹出。
      client: {
        overlay: {
          errors: true,
          warnings: false,
          runtimeErrors: (error) =>
            !(error && String(error.message || error).includes('ResizeObserver loop'))
        }
      },
      historyApiFallback: {
        index: '/index.html',
        rewrites: [
          { from: /^\/_p\/\d+\//, to: '/index.html' }
        ]
      }
    },
    // 依赖拆包：框架（react/framer-motion/router）单独成 chunk。
    // 好处是应用代码改动不会让这部分缓存失效，弱网下二次打开只需重下小得多的主包。
    optimization: isDev
      ? {}
      : {
          runtimeChunk: 'single',
          splitChunks: {
            chunks: 'all',
            cacheGroups: {
              vendor: {
                test: /[\\/]node_modules[\\/]/,
                name: 'vendor',
                priority: 10,
                reuseExistingChunk: true
              }
            }
          },
          minimizer: ['...', new CssMinimizerPlugin()]
        },
    plugins: [
      new HtmlWebpackPlugin({
        template: './index.html',
        inject: 'body'
      }),
      ...(isDev
        ? []
        : [
            new MiniCssExtractPlugin({
              filename: 'app.[contenthash:8].css',
              chunkFilename: '[name].[contenthash:8].css'
            })
          ])
    ]
  };
};
