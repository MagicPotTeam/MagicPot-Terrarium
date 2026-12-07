import { describe, expect, it } from 'vitest'

import { isTrustedRendererNavigation } from './rendererNavigation'

describe('renderer navigation policy', () => {
  it('allows navigation within the trusted renderer origin', () => {
    expect(
      isTrustedRendererNavigation('http://localhost:5173/settings', 'http://localhost:5173/')
    ).toBe(true)
  })

  it('blocks navigation to another origin or protocol', () => {
    const trustedUrl = 'http://localhost:5173/'

    expect(isTrustedRendererNavigation('https://example.com/', trustedUrl)).toBe(false)
    expect(isTrustedRendererNavigation('javascript:alert(1)', trustedUrl)).toBe(false)
    expect(isTrustedRendererNavigation('file:///C:/secret.html', trustedUrl)).toBe(false)
  })

  it('requires the same local file when the renderer is packaged', () => {
    const trustedUrl = 'file:///C:/app/resources/renderer/index.html'

    expect(isTrustedRendererNavigation(trustedUrl, trustedUrl)).toBe(true)
    expect(
      isTrustedRendererNavigation('file:///C:/app/resources/renderer/other.html', trustedUrl)
    ).toBe(false)
    // The same path on another machine (a network share) is another file.
    expect(
      isTrustedRendererNavigation(
        'file://attacker.example/C:/app/resources/renderer/index.html',
        trustedUrl
      )
    ).toBe(false)
    expect(
      isTrustedRendererNavigation(
        'file://localhost/C:/app/resources/renderer/index.html',
        trustedUrl
      )
    ).toBe(true)
  })

  it('recognizes the packaged page on Windows whatever the drive letter or path case', () => {
    // pathToFileURL keeps the drive letter as the exe was started; Chromium reports it upper case.
    const startedLowerCase = 'file:///c:/app/out/renderer/index.html'
    const reported = 'file:///C:/app/out/renderer/index.html'

    expect(isTrustedRendererNavigation(reported, startedLowerCase, 'win32')).toBe(true)
    expect(isTrustedRendererNavigation(`${reported}#/canvas`, startedLowerCase, 'win32')).toBe(true)
    expect(isTrustedRendererNavigation(startedLowerCase, reported, 'win32')).toBe(true)
    expect(
      isTrustedRendererNavigation('file:///C:/App/Out/Renderer/INDEX.html', reported, 'win32')
    ).toBe(true)
  })

  it('still requires the same file on Windows', () => {
    const trustedUrl = 'file:///c:/app/out/renderer/index.html'

    for (const url of [
      'file:///C:/app/out/renderer/other.html',
      'file:///D:/app/out/renderer/index.html',
      'file:///C:/app/out/index.html',
      'file:///C:/app/out/renderer/index.html/x',
      // The same path on another machine (a network share) is not the app's page.
      'file://attacker.example/C:/app/out/renderer/index.html',
      'http://localhost/C:/app/out/renderer/index.html'
    ]) {
      expect(isTrustedRendererNavigation(url, trustedUrl, 'win32'), url).toBe(false)
    }
  })

  it('recognizes a page started from a network share on Windows, on that share only', () => {
    const trustedUrl = 'file://fileserver/share/MagicPot/out/renderer/index.html'

    expect(
      isTrustedRendererNavigation(
        'file://FileServer/share/magicpot/out/renderer/index.html',
        trustedUrl,
        'win32'
      )
    ).toBe(true)
    expect(
      isTrustedRendererNavigation(
        'file:///share/MagicPot/out/renderer/index.html',
        trustedUrl,
        'win32'
      )
    ).toBe(false)
    expect(
      isTrustedRendererNavigation(
        'file://otherserver/share/MagicPot/out/renderer/index.html',
        trustedUrl,
        'win32'
      )
    ).toBe(false)
  })

  it('compares file paths with case on other platforms', () => {
    const trustedUrl = 'file:///opt/MagicPot/out/renderer/index.html'

    expect(isTrustedRendererNavigation(trustedUrl, trustedUrl, 'linux')).toBe(true)
    expect(
      isTrustedRendererNavigation(
        'file:///opt/magicpot/out/renderer/index.html',
        trustedUrl,
        'linux'
      )
    ).toBe(false)
    expect(
      isTrustedRendererNavigation(
        'file:///opt/MagicPot/out/renderer/INDEX.html',
        trustedUrl,
        'darwin'
      )
    ).toBe(false)
  })

  it('keeps comparing dev server origins exactly on Windows', () => {
    const trustedUrl = 'http://localhost:5173/'

    expect(isTrustedRendererNavigation('http://localhost:5173/Settings', trustedUrl, 'win32')).toBe(
      true
    )
    expect(isTrustedRendererNavigation('http://localhost:5174/', trustedUrl, 'win32')).toBe(false)
    expect(isTrustedRendererNavigation('https://localhost:5173/', trustedUrl, 'win32')).toBe(false)
    expect(isTrustedRendererNavigation('http://127.0.0.1:5173/', trustedUrl, 'win32')).toBe(false)
    expect(
      isTrustedRendererNavigation('file:///C:/app/out/renderer/index.html', trustedUrl, 'win32')
    ).toBe(false)
  })
})
