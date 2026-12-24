/**
 * GPU 截图后端：koffi 直调 DXGI Desktop Duplication（无外部进程）。
 *
 * 实测 vtable 索引（不要照头文件推，DXGI 实现比头文件多方法）：
 *   IDXGIFactory1        EnumAdapters          7
 *   IDXGIAdapter         EnumOutputs           7
 *   IDXGIOutput1         DuplicateOutput      22
 *   IDXGIOutputDuplication AcquireNextFrame     8
 *   IDXGIOutputDuplication ReleaseFrame       14
 *   ID3D11Device         CreateTexture2D       5
 *   ID3D11DeviceContext  CopyResource         47
 *   ID3D11DeviceContext  Map                 14
 *   ID3D11DeviceContext  Unmap               15
 *
 * 注意事项：
 *   - 第一帧是空帧（LastPresentTime=0），要循环 Acquire 到非零帧
 *   - MapDesktopSurface 在本机返回 DXGI_ERROR_UNSUPPORTED，只能走 staging 纹理拷贝
 *   - staging 纹理复用，不每帧重建
 */
import koffi from 'koffi'
import { screenMetrics } from './win32.js'

const DXGI_ERROR_WAIT_TIMEOUT = 0x887a0027
const DXGI_ERROR_ACCESS_LOST = 0x887a0026

const dxgi = koffi.load('dxgi.dll')
const d3d11 = koffi.load('d3d11.dll')

// 把系统定时器精度提到 1ms（默认 15.6ms 会把 30fps 的节奏拖到 22fps）。
// 进程退出后系统自动恢复，不需要 timeEndPeriod。
try {
  const winmm = koffi.load('winmm.dll')
  const timeBeginPeriod = winmm.func('uint32_t __stdcall timeBeginPeriod(uint32_t uPeriod)')
  timeBeginPeriod(1)
} catch { /* 提精度失败不影响功能，只是帧率略低 */ }

const D3D11_TEXTURE2D_DESC = koffi.struct('D3D11_TEXTURE2D_DESC', {
  Width: 'uint32_t', Height: 'uint32_t', MipLevels: 'uint32_t', ArraySize: 'uint32_t',
  Format: 'uint32_t', SampleCount: 'uint32_t', SampleQuality: 'uint32_t',
  Usage: 'uint32_t', BindFlags: 'uint32_t', CPUAccessFlags: 'uint32_t', MiscFlags: 'uint32_t',
})
const D3D11_MAPPED_SUBRESOURCE = koffi.struct('D3D11_MAPPED_SUBRESOURCE', {
  pData: 'void *', RowPitch: 'uint32_t', DepthPitch: 'uint32_t',
})

const CreateDXGIFactory1 = dxgi.func('int __stdcall CreateDXGIFactory1(const void *riid, _Out_ void **ppFactory)')
const D3D11CreateDevice = d3d11.func(
  'int __stdcall D3D11CreateDevice(void *pAdapter, int DriverType, void *Software, uint32_t Flags, const void *pFeatureLevels, uint32_t FeatureLevels, uint32_t SDKVersion, _Out_ void **ppDevice, _Out_ uint32_t *pFeatureLevel, _Out_ void **ppImmediateContext)'
)

const Fn_QI = koffi.proto('int __stdcall QueryInterface(void *self, const void *riid, _Out_ void **ppv)')
const Fn_Release = koffi.proto('uint32_t __stdcall Release(void *self)')
const Fn_EnumAdapters = koffi.proto('int __stdcall EnumAdapters(void *self, uint32_t index, _Out_ void **ppAdapter)')
const Fn_EnumOutputs = koffi.proto('int __stdcall EnumOutputs(void *self, uint32_t index, _Out_ void **ppOutput)')
const Fn_DuplicateOutput = koffi.proto('int __stdcall DuplicateOutput(void *self, void *pDevice, _Out_ void **ppDup)')
const Fn_Acquire = koffi.proto('int __stdcall AcquireNextFrame(void *self, uint32_t timeout, void *pFrameInfo, _Out_ void **ppResource)')
const Fn_ReleaseFrame = koffi.proto('int __stdcall ReleaseFrame(void *self)')
const Fn_CreateTexture2D = koffi.proto('int __stdcall CreateTexture2D(void *self, const D3D11_TEXTURE2D_DESC *pDesc, const void *pInitialData, _Out_ void **ppTex)')
const Fn_CopyResource = koffi.proto('int __stdcall CopyResource(void *self, void *pDst, void *pSrc)')
const Fn_Map = koffi.proto('int __stdcall Map(void *self, void *pResource, uint32_t subresource, uint32_t mapType, uint32_t flags, _Out_ D3D11_MAPPED_SUBRESOURCE *pMapped)')
const Fn_Unmap = koffi.proto('int __stdcall Unmap(void *self, void *pResource, uint32_t subresource)')

function guidBuffer(g) {
  const b = Buffer.alloc(16)
  b.writeUInt32LE(g.a >>> 0, 0)
  b.writeUInt16LE(g.b, 4)
  b.writeUInt16LE(g.c, 6)
  Buffer.from(g.d).copy(b, 8)
  return b
}
const IID_F = guidBuffer({ a: 0x770aae78, b: 0xf26f, c: 0x4dba, d: [0xa8, 0x29, 0x25, 0x3c, 0x83, 0xd1, 0xb3, 0x87] })
const IID_O1 = guidBuffer({ a: 0x00cddea8, b: 0x939b, c: 0x4b83, d: [0xa3, 0x40, 0xa6, 0x85, 0x22, 0x66, 0x66, 0xcc] })
const IID_TEX = guidBuffer({ a: 0x6f15aaf2, b: 0xd208, c: 0x4e89, d: [0x9a, 0xb4, 0x48, 0x95, 0x35, 0xd3, 0x4f, 0x9c] })

function vfn(o, i) {
  const v = koffi.decode(o, 'void *')
  return koffi.decode(v, `void *[${i + 1}]`)[i]
}
function call(o, i, p, ...a) {
  return koffi.call(vfn(o, i), p, o, ...a)
}
const hex = (hr) => '0x' + (hr >>> 0).toString(16)
function check(hr, what) {
  if ((hr >>> 0) !== 0) throw new Error(`${what} failed: ${hex(hr)}`)
}

/**
 * 创建 DXGI 采集器（长驻）。失败抛错，由调用方回退 GDI。
 * @param {{timeoutMs?:number, maxWaitMs?:number}} options
 */
export function createDxgiCapture(options = {}) {
  const timeoutMs = options.timeoutMs ?? 100
  const maxWaitMs = options.maxWaitMs ?? 600

  // 初始化半途失败时把已创建的 COM 对象全部释放，别泄漏
  const created = []
  let factoryOut, adapterOut, outputOut, out1Out, deviceOut, ctxOut, duplOut, stagingOut
  try {
    factoryOut = [null]
    check(CreateDXGIFactory1(IID_F, factoryOut), 'CreateDXGIFactory1')
    created.push(factoryOut[0])

    adapterOut = [null]
    check(call(factoryOut[0], 7, Fn_EnumAdapters, 0, adapterOut), 'EnumAdapters(0)')
    created.push(adapterOut[0])

    outputOut = [null]
    check(call(adapterOut[0], 7, Fn_EnumOutputs, 0, outputOut), 'EnumOutputs(0)')
    created.push(outputOut[0])

    out1Out = [null]
    check(call(outputOut[0], 0, Fn_QI, IID_O1, out1Out), 'QI IDXGIOutput1')
    created.push(out1Out[0])

    const levelOut = [0]
    deviceOut = [null]
    ctxOut = [null]
    check(D3D11CreateDevice(null, 1, null, 0x20, null, 0, 7, deviceOut, levelOut, ctxOut), 'D3D11CreateDevice')
    created.push(deviceOut[0])

    duplOut = [null]
    check(call(out1Out[0], 22, Fn_DuplicateOutput, deviceOut[0], duplOut), 'DuplicateOutput')
    created.push(duplOut[0])

    // 尺寸从主屏拿（与 GDI 一致）
    const SW = getPrimaryWidth()
    const SH = getPrimaryHeight()

    // staging 纹理复用
    const desc = {
      Width: SW, Height: SH, MipLevels: 1, ArraySize: 1, Format: 87,
      SampleCount: 1, SampleQuality: 0, Usage: 3, BindFlags: 0, CPUAccessFlags: 0x20000, MiscFlags: 0,
    }
    stagingOut = [null]
    check(call(deviceOut[0], 5, Fn_CreateTexture2D, desc, null, stagingOut), 'CreateTexture2D(staging)')
    created.push(stagingOut[0])
  } catch (err) {
    for (const o of created.reverse()) {
      try { call(o, 2, Fn_Release) } catch { /* ignore */ }
    }
    throw err
  }

  const SW = getPrimaryWidth()
  const SH = getPrimaryHeight()
  const staging = stagingOut[0]

  const frameInfo = Buffer.alloc(64)
  let disposed = false
  let lastGood = null

  function grab() {
    if (disposed) throw new Error('DXGI capture already disposed')
    const deadline = Date.now() + maxWaitMs
    let resource = null
    while (Date.now() < deadline) {
      const resOut = [null]
      const hr = call(duplOut[0], 8, Fn_Acquire, timeoutMs, frameInfo, resOut)
      const lastPresent = frameInfo.readBigInt64LE(0)
      if (hr === 0 && lastPresent > 0n && resOut[0]) {
        resource = resOut[0]
        break
      }
      if (hr === 0) {
        // 空帧：释放后重试
        call(duplOut[0], 14, Fn_ReleaseFrame)
      } else if ((hr >>> 0) === DXGI_ERROR_ACCESS_LOST) {
        throw new Error('DXGI 桌面复制会话丢失（ACCESS_LOST），需要重建')
      } else if ((hr >>> 0) !== DXGI_ERROR_WAIT_TIMEOUT) {
        throw new Error(`AcquireNextFrame failed: ${hex(hr)}`)
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    }
    // 桌面静止时 DXGI 不出新帧：复用上一帧，不抛错（否则静态画面会把后端永久降级成 GDI）
    if (!resource) {
      if (lastGood) return { ...lastGood, stale: true }
      throw new Error(`等待桌面新帧超时（${maxWaitMs}ms），且还没有可复用的帧`)
    }

    const texOut = [null]
    let tex = null
    try {
      check(call(resource, 0, Fn_QI, IID_TEX, texOut), 'QI ID3D11Texture2D')
      tex = texOut[0]
      check(call(ctxOut[0], 47, Fn_CopyResource, staging, tex), 'CopyResource')
      const mapped = { pData: null, RowPitch: 0, DepthPitch: 0 }
      check(call(ctxOut[0], 14, Fn_Map, staging, 0, 1, 0, mapped), 'Map')
      let bytes
      let pitch
      try {
        pitch = mapped.RowPitch
        bytes = koffi.decode(mapped.pData, 'uint8_t', pitch * SH)
      } finally {
        // decode 抛错也要 Unmap，否则 staging 纹理保持映射状态
        try { call(ctxOut[0], 15, Fn_Unmap, staging, 0) } catch { /* 释放阶段忽略 */ }
      }
      lastGood = { width: SW, height: SH, pitch, bgra: bytes }
      return { ...lastGood, stale: false }
    } finally {
      if (tex) call(tex, 2, Fn_Release)
      call(resource, 2, Fn_Release)
      call(duplOut[0], 14, Fn_ReleaseFrame)
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    try { call(staging, 2, Fn_Release) } catch { /* ignore */ }
    try { call(duplOut[0], 2, Fn_Release) } catch { /* ignore */ }
    try { call(ctxOut[0], 2, Fn_Release) } catch { /* ignore */ }
    try { call(deviceOut[0], 2, Fn_Release) } catch { /* ignore */ }
    try { call(out1Out[0], 2, Fn_Release) } catch { /* ignore */ }
    try { call(outputOut[0], 2, Fn_Release) } catch { /* ignore */ }
    try { call(adapterOut[0], 2, Fn_Release) } catch { /* ignore */ }
    try { call(factoryOut[0], 2, Fn_Release) } catch { /* ignore */ }
  }

  return { width: SW, height: SH, grab, dispose }
}

// 主屏尺寸从 win32 拿，避免和 screenMetrics 重复实现
function getPrimaryWidth() { return screenMetrics().primary.width }
function getPrimaryHeight() { return screenMetrics().primary.height }
