import { afterEach, describe, it, expect, spyOn } from 'bun:test';
import { renderHook, waitFor } from '@testing-library/react';
import React, { type ReactNode } from 'react';
import { StorageProvider, useStorage } from '../storage-context';

const wrapper = ({ children }: { readonly children: ReactNode }): React.JSX.Element => (
  <StorageProvider>{children}</StorageProvider>
);

const originalServerUrl = process.env.VITE_CANOPY_SERVER_URL;
const fetchSpiesCell: { current: readonly ReturnType<typeof spyOn>[] } = { current: [] };

afterEach(() => {
  if (originalServerUrl === undefined) {
    delete process.env.VITE_CANOPY_SERVER_URL;
  } else {
    process.env.VITE_CANOPY_SERVER_URL = originalServerUrl;
  }
  for (const spy of fetchSpiesCell.current) {
    spy.mockRestore();
  }
  fetchSpiesCell.current = [];
});

describe('StorageProvider transport selection', () => {
  it('initializes an in-process CanopyV0Client when VITE_CANOPY_SERVER_URL is unset', async () => {
    delete process.env.VITE_CANOPY_SERVER_URL;
    const { result } = renderHook(() => useStorage(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    expect(result.current.error).toBeNull();
    expect(result.current.client).not.toBeNull();
    const listResult = await result.current.client?.graphs.listGraphs({});
    expect(listResult?.ok).toBe(true);
  });

  it('uses fetch transport targeting VITE_CANOPY_SERVER_URL when configured', async () => {
    process.env.VITE_CANOPY_SERVER_URL = 'https://canopy.example.test';
    const urlsCell: { current: readonly string[] } = { current: [] };

    const spy = spyOn(globalThis, 'fetch').mockImplementation(
      Object.assign(
        async (input: string | URL | Request): Promise<Response> => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          urlsCell.current = [...urlsCell.current, url];
          return Response.json(
            { ok: true, value: { graphs: [] } },
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            },
          );
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    fetchSpiesCell.current = [...fetchSpiesCell.current, spy];

    const { result } = renderHook(() => useStorage(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    expect(result.current.client).not.toBeNull();
    const listResult = await result.current.client?.graphs.listGraphs({});
    expect(listResult?.ok).toBe(true);
    expect(urlsCell.current).toEqual(['https://canopy.example.test/v0/graphs']);
  });
});
