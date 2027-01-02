const path = require("path");
const HtmlWebpackPlugin = require("html-webpack-plugin");
const MiniCssExtractPlugin = require("mini-css-extract-plugin");
const WasmPackPlugin = require("@wasm-tool/wasm-pack-plugin");
const { marked } = require("marked");
const frontMatter = require("front-matter");
const fs = require("fs");
const Dotenv = require("dotenv-webpack");

const dist = path.resolve(__dirname, "dist");

// The articles, in reading order. Each one's header image is
// `static/<slug>-<width>.jpg`, and `color` is the page color that goes with it.
const blogDir = "./blog";
const articles = fs
  .readdirSync(blogDir)
  .filter((file) => file.endsWith(".md"))
  .map((file) => {
    const md = fs.readFileSync(path.join(blogDir, file), "utf8");
    const { attributes, body } = frontMatter(md);
    return {
      slug: file.replace(/\.md$/, ""),
      title: attributes.title,
      description: attributes.excerpt,
      order: attributes.order,
      color: attributes.color,
      content: marked(body),
    };
  })
  .sort((a, b) => a.order - b.order);

function articlePagePlugin(page) {
  return new HtmlWebpackPlugin({
    filename: `${page.slug}.html`,
    template: "./html/blog-template.html",
    templateParameters: {
      hasImage: true,
      noindex: false,
      ...page,
      otherArticles: articles.filter(({ slug }) => slug !== page.slug),
    },
  });
}

const blogPostPlugins = articles.map(articlePagePlugin);

const privacyPolicyPlugin = articlePagePlugin({
  slug: "privacy-policy",
  title: "Privacy Policy",
  description: "How Mandelbrot.site collects, uses and shares information.",
  color: "#1c1c1f",
  content: fs.readFileSync("./html/privacy-policy.html", "utf8"),
  hasImage: false,
  noindex: true,
});

// Module ids are part of the wasm's file name. Ids taken from module paths are
// the same in both bundles, so the page and the workers download one file.
const optimization = { moduleIds: "hashed" };

// The service worker is generated after the build by `generate-sw.js`, which
// globs the complete `dist` so the app bundle and the worker/WASM (emitted by a
// separate webpack compilation) are precached together as one consistent set.
const appConfig = {
  // The worker's compilation builds the wasm that both import.
  dependencies: ["worker"],
  entry: "./js/index.ts",
  plugins: [
    new Dotenv({ systemvars: true }),
    new HtmlWebpackPlugin({
      template: "html/index.html",
      root: path.resolve(__dirname, "."),
    }),
    ...blogPostPlugins,
    privacyPolicyPlugin,
    // Browsers keep stylesheets for a year (deploy/nginx.conf), so each version
    // needs its own name. HtmlWebpackPlugin links it from every page.
    new MiniCssExtractPlugin({ filename: "[name].[contenthash:8].css" }),
  ],
  module: {
    rules: [
      {
        test: /\.tsx?$/,
        use: [
          {
            loader: "ts-loader",
            options: {
              transpileOnly: true,
              compilerOptions: {
                sourceMap: true,
              },
            },
          },
        ],
        exclude: /node_modules/,
      },
      {
        test: /\.(css|scss)$/i,
        use: [
          {
            loader: MiniCssExtractPlugin.loader,
            options: { publicPath: "css/" },
          },
          "css-loader",
          "sass-loader",
        ],
      },
      {
        test: /\.(png|jpe?g|gif|svg|ico)$/i,
        use: [{ loader: "file-loader?name=./static/[name].[ext]" }],
      },
      {
        test: /\.(webmanifest|xml)$/i,
        use: [{ loader: "file-loader?name=./[name].[ext]" }],
      },
    ],
  },
  resolve: {
    extensions: [".ts", ".tsx", ".js"],
  },
  output: { path: dist, filename: "app.js" },
  experiments: { asyncWebAssembly: true },
  optimization,
  devtool: "source-map",
};

const workerConfig = {
  name: "worker",
  entry: "./js/worker.js",
  target: "webworker",
  plugins: [
    new WasmPackPlugin({
      crateDirectory: path.resolve(__dirname, "../mandelbrot"),
    }),
  ],
  module: {
    rules: [
      {
        test: /\.ts$/,
        use: [
          {
            loader: "ts-loader",
            options: {
              transpileOnly: true,
              compilerOptions: {
                sourceMap: true,
              },
            },
          },
        ],
        exclude: /node_modules/,
      },
      {
        test: /\.wasm$/,
        // Both wasm-pack outputs (pkg/ and pkg-relaxed/) are wasm modules
        // compiled by asyncWebAssembly, not file assets.
        exclude: /pkg(-relaxed)?\/.*\.wasm$/,
        type: "asset/resource",
        generator: {
          filename: "[name][ext]",
        },
      },
    ],
  },
  resolve: {
    extensions: [".ts", ".js", ".wasm"],
  },
  output: { path: dist, filename: "worker.js" },
  experiments: { asyncWebAssembly: true },
  optimization,
  devtool: "source-map",
};

module.exports = [appConfig, workerConfig];
