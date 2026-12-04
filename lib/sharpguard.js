// cr: Abdul MD
// lib/sharpguard.js — "sharp" ka native libvips (libvips-cpp.so.42) na milne par bot crash na ho.
// Agar sharp load ho jaye to wohi use hota hai; warna jimp par mabni halka fallback mil jata hai
// (resize / jpeg / png / metadata / toBuffer / raw) taake QR + Pair Code + thumbnails kaam karte rahein.
'use strict'

const Module = require('module')

let fallback = null
let warned = false
let installed = false

const SHARP_ERR = /sharp|libvips|ERR_DLOPEN_FAILED|linux-x64|linuxmusl|cannot open shared object|Could not load/i

function buildFallback() {
  const Jimp = require('jimp')

  const toJimp = async (input, opts) => {
    if (opts && opts.create) {
      const { width, height, background } = opts.create
      let color = 0x00000000
      if (background && typeof background === 'object') {
        const { r = 0, g = 0, b = 0, alpha = 1 } = background
        color = Jimp.rgbaToInt(r, g, b, Math.round((alpha <= 1 ? alpha : alpha / 255) * 255))
      }
      return new Jimp(width, height, color)
    }
    if (input && input.data && input.info) {
      // raw pixel input
      const { width, height, channels = 4 } = input.info
      const img = new Jimp(width, height)
      const src = input.data
      for (let i = 0, p = 0; i < width * height; i++) {
        img.bitmap.data[i * 4] = src[p++]
        img.bitmap.data[i * 4 + 1] = src[p++]
        img.bitmap.data[i * 4 + 2] = src[p++]
        img.bitmap.data[i * 4 + 3] = channels === 4 ? src[p++] : 255
      }
      return img
    }
    return Jimp.read(input)
  }

  class SharpLite {
    constructor(input, opts) {
      this._input = input
      this._opts = opts || {}
      this._ops = []
      this._format = null
      this._quality = 80
      this._raw = false
      this._alpha = true
    }
    clone() {
      const c = new SharpLite(this._input, this._opts)
      c._ops = this._ops.slice()
      c._format = this._format
      c._quality = this._quality
      c._raw = this._raw
      c._alpha = this._alpha
      return c
    }
    resize(w, h, o) {
      if (w && typeof w === 'object') { o = w; h = w.height; w = w.width }
      this._ops.push(['resize', w || null, h || null, o || {}])
      return this
    }
    rotate(deg) { this._ops.push(['rotate', typeof deg === 'number' ? deg : 0]); return this }
    flip() { this._ops.push(['flip']); return this }
    flop() { this._ops.push(['flop']); return this }
    grayscale() { this._ops.push(['gray']); return this }
    greyscale() { return this.grayscale() }
    blur(s) { this._ops.push(['blur', Math.max(1, Math.round(s || 3))]); return this }
    extract({ left = 0, top = 0, width, height } = {}) { this._ops.push(['crop', left, top, width, height]); return this }
    removeAlpha() { this._alpha = false; return this }
    ensureAlpha() { this._alpha = true; return this }
    raw() { this._raw = true; return this }
    jpeg(o) { this._format = 'jpeg'; if (o && o.quality) this._quality = o.quality; return this }
    png() { this._format = 'png'; return this }
    webp(o) { this._format = 'png'; if (o && o.quality) this._quality = o.quality; return this } // jimp webp nahi banata
    toFormat(f, o) { return /jpe?g/i.test(f) ? this.jpeg(o) : this.png() }
    composite() { return this } // fallback mein overlay skip (base image wapas milti hai)
    withMetadata() { return this }
    rotateAuto() { return this }

    async _render() {
      const img = await toJimp(this._input, this._opts)
      for (const op of this._ops) {
        if (op[0] === 'resize') {
          const [, w, h, o] = op
          const W = w || Jimp.AUTO
          const H = h || Jimp.AUTO
          if (w && h && o.fit === 'contain') img.contain(w, h)
          else if (w && h && (o.fit === 'inside' || o.fit === 'outside')) img.scaleToFit(w, h)
          else if (w && h && o.fit === 'fill') img.resize(w, h)
          else if (w && h) img.cover(w, h)
          else img.resize(W, H)
        } else if (op[0] === 'rotate') img.rotate(op[1])
        else if (op[0] === 'flip') img.flip(false, true)
        else if (op[0] === 'flop') img.flip(true, false)
        else if (op[0] === 'gray') img.greyscale()
        else if (op[0] === 'blur') img.blur(op[1])
        else if (op[0] === 'crop') img.crop(op[1], op[2], op[3] || img.bitmap.width - op[1], op[4] || img.bitmap.height - op[2])
      }
      return img
    }

    async toBuffer(options) {
      const img = await this._render()
      let data
      let channels = 4
      if (this._raw) {
        const rgba = img.bitmap.data
        if (this._alpha) data = Buffer.from(rgba)
        else {
          channels = 3
          data = Buffer.alloc(img.bitmap.width * img.bitmap.height * 3)
          for (let i = 0, j = 0; i < rgba.length; i += 4) { data[j++] = rgba[i]; data[j++] = rgba[i + 1]; data[j++] = rgba[i + 2] }
        }
      } else if (this._format === 'jpeg') {
        img.quality(this._quality)
        data = await img.getBufferAsync(Jimp.MIME_JPEG)
      } else {
        data = await img.getBufferAsync(Jimp.MIME_PNG)
      }
      if (options && options.resolveWithObject) {
        return { data, info: { width: img.bitmap.width, height: img.bitmap.height, channels, format: this._raw ? 'raw' : (this._format || 'png'), size: data.length } }
      }
      return data
    }

    async toFile(file) {
      const fs = require('fs')
      const data = await this.toBuffer()
      await fs.promises.writeFile(file, data)
      return { format: this._format || 'png', size: data.length }
    }

    async metadata() {
      const img = await toJimp(this._input, this._opts)
      return { width: img.bitmap.width, height: img.bitmap.height, format: String(img.getExtension() || 'png'), channels: 4, hasAlpha: true }
    }

    async stats() { return { isOpaque: true, dominant: { r: 0, g: 0, b: 0 }, channels: [] } }
  }

  const sharp = function sharp(input, opts) { return new SharpLite(input, opts) }
  sharp.isFallback = true
  sharp.versions = { vips: 'jimp-fallback' }
  sharp.format = {}
  sharp.cache = () => sharp
  sharp.concurrency = () => 1
  sharp.simd = () => false
  sharp.default = sharp
  return sharp
}

function install() {
  if (installed) return
  installed = true
  const origLoad = Module._load
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request !== 'sharp') return origLoad.apply(this, arguments)
    try {
      return origLoad.apply(this, arguments)
    } catch (e) {
      if (!SHARP_ERR.test(String((e && e.message) || e))) throw e
      if (!fallback) fallback = buildFallback()
      if (!warned) {
        warned = true
        console.log('[SHARP] Native sharp/libvips load nahi hua — jimp fallback active hai (QR + Pair Code chalte rahenge). Fix: Dockerfile mein libvips42 install karein.')
      }
      return fallback
    }
  }
}

module.exports = { install, buildFallback }
