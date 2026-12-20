import { createAddressService } from '../server/service';
import { isAddressRecord, isCountryCode, isObject, MAX_BATCH_SIZE } from '../shared/address';
import type { AddressCatalog, GenerateOptions, GenerateResult } from '../shared/types';
const API_ROOT = '/api/address';
const SERVER_ATTEMPT_TIMEOUT_MS = 10_000;

class UpstreamFallbackError extends Error {
  constructor(message: string) {
    super(message);
  }
}

let browserFallbackService: ReturnType<typeof createAddressService> | null = null;
function getBrowserFallbackService() {
  browserFallbackService ??= createAddressService({
    userAgent: '',
    allowMissingOrigin: true,
    disableRateLimitForTests: true,
    disableEdgeCacheForTests: true,
    fetcher: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.delete('User-Agent');
      return fetch(input, { ...init, headers, redirect: 'follow' });
    },
  });
  return browserFallbackService;
}

async function readResponse(response: Response, allowFallback = false): Promise<unknown> {
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error(
      response.ok
        ? '在线地址服务暂未就绪，请稍后重试。'
        : '在线地址服务返回异常（HTTP ' + response.status + '），请稍后重试。',
    );
  }
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    throw new Error('在线地址服务响应格式异常，请稍后重试。');
  }
  if (!response.ok) {
    const message =
      isObject(value) && typeof value.error === 'string' ? value.error : '地址服务暂时不可用。';
    const code = isObject(value) && typeof value.code === 'string' ? value.code : '';
    if (allowFallback && (code === 'UPSTREAM_UNAVAILABLE' || code === 'RATE_LIMIT')) {
      throw new UpstreamFallbackError(message);
    }
    throw new Error(message);
  }
  return value;
}

function validateGenerateResult(value: unknown): GenerateResult {
  if (
    !isObject(value) ||
    !Array.isArray(value.records) ||
    value.records.length > MAX_BATCH_SIZE ||
    !value.records.every(isAddressRecord) ||
    !Array.isArray(value.warnings) ||
    !value.warnings.every((item) => typeof item === 'string') ||
    !['hit', 'miss'].includes(String(value.cache)) ||
    typeof value.queryArea !== 'string'
  ) {
    throw new Error('地址响应格式不正确，未展示异常数据。');
  }
  return value as unknown as GenerateResult;
}
export async function loadCatalog(signal: AbortSignal): Promise<AddressCatalog> {
  const value = await readResponse(
    await fetch(`${API_ROOT}/catalog`, {
      signal,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    }),
  );
  if (
    !isObject(value) ||
    !Array.isArray(value.countries) ||
    !value.countries.length ||
    typeof value.ready !== 'boolean' ||
    typeof value.configurationMessage !== 'string' ||
    typeof value.turnstileSiteKey !== 'string' ||
    typeof value.maxCount !== 'number' ||
    typeof value.source !== 'string'
  )
    throw new Error('地址目录响应格式不正确。');
  for (const country of value.countries as unknown[]) {
    if (
      !isObject(country) ||
      !isCountryCode(country.code) ||
      typeof country.name !== 'string' ||
      typeof country.englishName !== 'string' ||
      !Array.isArray(country.regions)
    )
      throw new Error('国家目录无效。');
    for (const region of country.regions as unknown[]) {
      if (
        !isObject(region) ||
        typeof region.code !== 'string' ||
        typeof region.name !== 'string' ||
        !Array.isArray(region.cities)
      )
        throw new Error('地区目录无效。');
      for (const city of region.cities as unknown[]) {
        if (!isObject(city) || typeof city.id !== 'string' || typeof city.name !== 'string')
          throw new Error('城市目录无效。');
      }
    }
  }
  return value as unknown as AddressCatalog;
}
export async function generateAddresses(
  options: GenerateOptions,
  signal: AbortSignal,
): Promise<GenerateResult> {
  const serverController = new AbortController();
  let serverTimedOut = false;
  const onParentAbort = () => serverController.abort();
  signal.addEventListener('abort', onParentAbort, { once: true });
  if (signal.aborted) serverController.abort();
  const serverTimer = setTimeout(() => {
    serverTimedOut = true;
    serverController.abort();
  }, SERVER_ATTEMPT_TIMEOUT_MS);

  try {
    const value = await readResponse(
      await fetch(`${API_ROOT}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(options),
        credentials: 'same-origin',
        signal: serverController.signal,
      }),
      true,
    );
    return validateGenerateResult(value);
  } catch (error) {
    const shouldFallback =
      !signal.aborted && (error instanceof UpstreamFallbackError || serverTimedOut);
    if (!shouldFallback) throw error;
    // Fall back to direct browser OSM lookup when Cloudflare's shared Worker egress IP is throttled.
    const fallbackResponse = await getBrowserFallbackService().generate({
      request: new Request('https://address.local/api/address/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(options),
        signal,
      }),
      waitUntil: () => {},
    });
    return validateGenerateResult(await readResponse(fallbackResponse));
  } finally {
    clearTimeout(serverTimer);
    signal.removeEventListener('abort', onParentAbort);
  }
}
