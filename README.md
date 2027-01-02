<p align="center">
  <a href="https://mandelbrot.site">
    <img src="https://raw.githubusercontent.com/rosslh/mandelbrot.site/main/icon.png" height="50px" width="50px" alt="Mandelbrot.site icon">
  </a>
</p>

<h1 align="center">Mandelbrot.site</h1>

<p align="center">
  <a href="https://mandelbrot.site">Mandelbrot.site</a> is an interactive Mandelbrot set explorer that runs in your browser. Zoom, adjust the rendering, save images, and share exact views with a link.
</p>

<p align="center">
  <img src="https://img.shields.io/github/check-runs/rosslh/mandelbrot.site/main?style=flat&label=Checks" alt="GitHub branch check runs">
  <img src="https://img.shields.io/uptimerobot/status/m792388109-4c544ded2b0e440130ddd401?up_message=online&style=flat&label=Status" alt="Uptime Robot status">
  <img src="https://img.shields.io/uptimerobot/ratio/m792388109-4c544ded2b0e440130ddd401?style=flat&label=Uptime%20(1mo)" alt="Uptime Robot ratio (30 days)">
  <a href="https://mapledeploy.ca/?utm_source=badge&utm_medium=referral&utm_campaign=server-f1b4d852&utm_content=markdown-shields"><img src="https://mapledeploy.ca/api/badge/shields" alt="Hosted in Canada with MapleDeploy"></a>
</p>

<p align="center">
  As seen in:
  <a href="https://www.sciencefocus.com/science/the-two-numbers-that-could-solve-maths-biggest-mysteries/">BBC Science Focus</a> •
  <a href="https://www.creativemachine.io/cm-tam/educational-art/benoit-mandelbrot">Creative Machine</a> •
  <a href="https://news.ycombinator.com/item?id=43375676">Hacker News</a> •
  <a href="https://www.sciencenews.org/article/fractals-math-science-society-50-years">Science News</a>
</p>

## Features

- **Unlimited zoom:** go far past the limits of ordinary floating-point numbers. Tests cover magnifications up to 10<sup>275</sup>.
- **Coloring:** choose escape-time, distance-estimate, or atom-domain (period) coloring, then adjust the palette with a live histogram. Most color changes apply instantly.
- **Julia sets and orbits:** preview both for the point under your cursor.
- **Point inspection:** ctrl+hover, or touch and hold, to see a point's exact coordinates, escape time, distance to the set, and period.
- **Multibrot sets:** change the exponent to explore related fractals.
- **Export:** save high-resolution PNGs, raw iteration data, or a zoom animation as a video.
- **Save and share:** pin your favorite locations, or share a link to the exact view and settings.

## Gallery

https://github.com/user-attachments/assets/9d825ade-b058-48c2-b6b8-523e63046b01

<p align="center">
  <em>Zooming into Seahorse Valley at 3×10<sup>23</sup> magnification (warning: flashing colors)</em>
</p>

<img src="https://raw.githubusercontent.com/rosslh/mandelbrot.site/main/example-images/mandelbrot-01.png" height="200px" alt="Mandelbrot Example 1"> <img src="https://raw.githubusercontent.com/rosslh/mandelbrot.site/main/example-images/mandelbrot-02.png" height="200px" alt="Mandelbrot Example 2">

[View more images](/example-images)

## How it works

Fractal tiles are rendered entirely in your browser. The maths is written in [Rust](https://rust-lang.org/), compiled to [WebAssembly](https://webassembly.org/), and run in parallel in Web Workers. The interface uses TypeScript, [Preact](https://preactjs.com/), and [Leaflet](https://leafletjs.com/), a library for interactive maps. The site is also a [Progressive Web App](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps) that works offline.

- **Deep zoom:** 64-bit floats run out of precision around zoom level 46. Beyond that, [perturbation theory](https://en.wikipedia.org/wiki/Plotting_algorithms_for_the_Mandelbrot_set#Perturbation_theory_and_series_approximation) takes over: one reference orbit is computed with arbitrary precision, and each pixel is iterated as a tiny offset from it, rebasing to avoid glitches.
- **Speed:** the renderer uses SIMD, skips solid interior regions with Mariani-Silver subdivision, and ships a faster build for browsers with relaxed SIMD. On computers with a supported GPU, WebGPU draws many of the deep views.
- **Benchmarks:** performance changes are measured in Chrome on real user views and checked for visible differences. Every experiment, shipped or rejected, is recorded in the [benchmark log](bench/LOG.md).

For a longer introduction, read [How Mandelbrot.site Was Built](client/blog/how-mandelbrot-site-was-built.md).

## Development

Install [Rust](https://rust-lang.org/) and the [Node.js](https://nodejs.org/) version in [`client/.nvmrc`](client/.nvmrc), then:

```bash
git clone https://github.com/rosslh/Mandelbrot.site.git
cd Mandelbrot.site/client
npm install
npm run dev
```

Contributions are welcome. See the [contributing guide](CONTRIBUTING.md) and [open issues](https://github.com/rosslh/Mandelbrot.site/issues).

## Contributors

[Ross Hill](https://github.com/rosslh), [Joseph Weissman](https://github.com/jweissman), and [Shubhankar Shandilya](https://github.com/shubhankar-shandilya-india).

## License

[MIT](LICENSE)
