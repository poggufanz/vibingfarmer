// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'

vi.mock('../qr.js', () => ({
  addressQrDataUrl: vi.fn(async () => {
    throw new Error('qr failed')
  }),
}))

import ReceiveScreen from '../ReceiveScreen.jsx'

afterEach(cleanup)

describe('ReceiveScreen QR', () => {
  it('shows a fallback instead of Loading QR when QR generation fails', async () => {
    render(<ReceiveScreen publicKey="GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVWXY" />)

    await waitFor(() => expect(screen.queryByText(/loading qr/i)).toBeNull())
    expect(screen.getByText(/qr code unavailable/i)).toBeTruthy()
  })
})
