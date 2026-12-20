// Adapted from jiangnan1224/AddressGenerator, feature/real-addresses (MIT).
// Split and adapted for LUOPO Tools. See ../THIRD_PARTY_NOTICES.md.
import {
  USER_AGENT,
  PHOTON_REVERSE_URL,
  OVERPASS_ENDPOINTS,
  NOMINATIM_REVERSE_URL,
  PHOTON_TAG_FILTERS,
  RESIDENTIAL_BUILDINGS,
  COMMERCIAL_BUILDINGS,
  COMMERCIAL_AMENITIES,
  COMMERCIAL_TOURISM,
  CN_DISTRICT_PATTERN,
  JP_BARE_CHOME,
} from './settings.js';
import { classifyTags, osmUrl } from './candidates.js';
const COOLDOWN_MS = 120_000;
let nextReverse = 0;
let photonCooldownUntil = 0;
let nominatimCooldownUntil = 0;
async function reserveReverseSlot(signal, deadline = Infinity) {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const at = Math.max(Date.now(), nextReverse);
  if (at + 250 > deadline) throw new Error('Reverse lookup budget exhausted');
  const reserved = at + 1100;
  nextReverse = reserved;
  const delay = at - Date.now();
  if (delay > 0)
    await new Promise((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer);
        if (nextReverse === reserved) nextReverse = Math.max(Date.now(), at);
        reject(new DOMException('Aborted', 'AbortError'));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', abort);
        resolve();
      }, delay);
      signal?.addEventListener('abort', abort, { once: true });
    });
}
export function createSources(fetcher = fetch, parent, userAgent = USER_AGENT) {
  const useDefaultFetch = fetcher === fetch;
  async function fetchJson(url, options = {}, timeoutMs = 5000) {
    if (parent?.aborted) throw new DOMException('Aborted', 'AbortError');
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (parent?.aborted) abort();
    parent?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, Math.max(1, timeoutMs));
    try {
      const response = await fetcher(url, {
        ...options,
        redirect: 'manual',
        headers: {
          ...(userAgent ? { 'User-Agent': userAgent } : {}),
          Accept: 'application/json, */*;q=0.8',
          ...options.headers,
        },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const reader = response.body?.getReader();
      if (!reader) throw new Error('Missing response body');
      const parts = [];
      let length = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          length += value.byteLength;
          if (length > 700000) {
            await reader.cancel();
            throw new Error('Map response too large');
          }
          parts.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const part of parts) {
        bytes.set(part, offset);
        offset += part.byteLength;
      }
      try {
        return JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        throw new Error('Invalid JSON response');
      }
    } finally {
      clearTimeout(timer);
      parent?.removeEventListener('abort', abort);
    }
  }
  function budgetedTimeout(deadline, maxMs) {
    return Math.max(0, Math.min(maxMs, deadline - Date.now()));
  }

  function fromPhotonFeature(feature) {
    if (!feature || typeof feature !== 'object') return null;
    const coordinates = feature.geometry?.coordinates;
    if (!Array.isArray(coordinates) || coordinates.length < 2) return null;
    const p = feature.properties || {};
    const [lng, lat] = coordinates;
    const osmTypes = { N: 'node', W: 'way', R: 'relation' };
    return {
      parts: {
        houseNumber: p.housenumber,
        street: p.street,
        locality: p.locality,
        district: p.district,
        city: p.city,
        county: p.county,
        state: p.state,
        postcode: p.postcode,
      },
      countryCode: p.countrycode,
      kind: classifyTags({ [p.osm_key]: p.osm_value }),
      category: `${p.osm_key}=${p.osm_value}`,
      placeName: p.name || '',
      lat,
      lng,
      osmUrl: osmUrl(osmTypes[p.osm_type], p.osm_id),
    };
  }

  function extractOverpassAreaContext(elements) {
    const areas = elements
      .filter((el) => el && el.type === 'area' && el.tags)
      .map((el) => ({ level: Number(el.tags.admin_level) || 99, tags: el.tags }))
      .sort((a, b) => a.level - b.level);
    if (!areas.length) return {};

    let countryCode;
    for (const area of areas) {
      const iso = (area.tags['ISO3166-1'] || area.tags['ISO3166-1:alpha2'] || '').trim();
      if (/^[A-Za-z]{2}$/.test(iso)) countryCode = iso.toUpperCase();
    }
    const byLevel = (level) => areas.find((a) => a.level === level)?.tags.name;
    const l4Tags = areas.find((a) => a.level === 4)?.tags;

    if (countryCode === 'HK') {
      const hkHints = areas
        .filter((a) => a.level >= 5 && a.tags.name)
        .sort((a, b) => b.level - a.level)
        .map((a) => a.tags.name);
      return { countryCode, hkHints };
    }
    if (countryCode === 'CN') {
      const state = byLevel(4);
      const city = byLevel(5) || (/市$/.test(state || '') ? state : undefined);
      const cityDistrict = [byLevel(6), byLevel(7), byLevel(8)].find(
        (name) =>
          name &&
          (CN_DISTRICT_PATTERN.test(name) || (/市$/.test(name) && name !== city && name !== state)),
      );
      return { countryCode, state, city, cityDistrict };
    }
    if (countryCode === 'JP') {
      return {
        countryCode,
        state: byLevel(4),
        city: byLevel(7) || byLevel(6),
        district: byLevel(8),
        locality: byLevel(9) || byLevel(10),
      };
    }
    if (countryCode === 'KR') {
      const state = byLevel(4);
      return {
        countryCode,
        state,
        city: byLevel(5) || state,
        cityDistrict: byLevel(6),
        locality: byLevel(8),
      };
    }
    if (countryCode === 'TW') {
      return {
        countryCode,
        state: byLevel(4),
        city: byLevel(6) || byLevel(4),
        district: byLevel(7) || byLevel(8),
      };
    }
    if (countryCode === 'SG') {
      return {
        countryCode,
        state: byLevel(5) || byLevel(4),
        city: byLevel(2) || 'Singapore',
        district: byLevel(6),
      };
    }

    const usIso2 =
      countryCode === 'US' ? /^US-([A-Z]{2})$/.exec(l4Tags?.['ISO3166-2'] || '') : null;
    const state = usIso2?.[1] || byLevel(4) || (countryCode !== 'US' ? byLevel(5) : undefined);
    const l6 = byLevel(6);
    const isCountyLike =
      /\b(county|parish|kreis|landkreis|department|département|provincia)\b/i.test(l6 || '');
    const city =
      byLevel(8) ||
      byLevel(7) ||
      (!isCountyLike ? l6 : undefined) ||
      (countryCode !== 'US' ? byLevel(5) || byLevel(4) : undefined);
    const county = isCountyLike ? l6 : undefined;
    return { countryCode, state, city, county };
  }

  function fromOverpassElement(element, areaContext = {}) {
    if (!element || typeof element !== 'object') return null;
    const t = element.tags || {};
    const lat = element.lat ?? element.center?.lat;
    const lng = element.lon ?? element.center?.lon;
    const categoryKey = ['shop', 'office', 'amenity', 'tourism', 'craft', 'building'].find(
      (k) => t[k],
    );
    const rawNeighbourhood = t['addr:neighbourhood'];
    const rawQuarter = t['addr:quarter'];
    const combinedLocality =
      rawQuarter && rawNeighbourhood && JP_BARE_CHOME.test(rawNeighbourhood)
        ? `${rawQuarter}${rawNeighbourhood}`
        : rawNeighbourhood || rawQuarter;
    return {
      parts: {
        houseNumber: t['addr:housenumber'],
        // 日本地址用"番"（addr:block_number）代替街道
        street: t['addr:street'] || t['addr:block_number'] || t['addr:place'],
        locality: combinedLocality || areaContext.locality,
        district: t['addr:district'] || t['addr:suburb'] || areaContext.district,
        ...(areaContext.cityDistrict ? { cityDistrict: areaContext.cityDistrict } : {}),
        city: t['addr:city'] || t['addr:town'] || t['addr:village'] || areaContext.city,
        county: t['addr:county'] || areaContext.county,
        state: t['addr:province'] || t['addr:state'] || areaContext.state,
        postcode: t['addr:postcode'],
        ...(areaContext.hkHints?.length ? { hkHints: areaContext.hkHints } : {}),
      },
      countryCode: t['addr:country'] || areaContext.countryCode,
      kind: classifyTags(t),
      category: categoryKey ? `${categoryKey}=${t[categoryKey]}` : 'address',
      placeName: t.name || '',
      lat,
      lng,
      osmUrl: osmUrl(element.type, element.id),
    };
  }

  async function searchPhoton(location, type, radiusKm, deadline) {
    if (useDefaultFetch && Date.now() < photonCooldownUntil) {
      throw new Error('Photon cooldown');
    }
    const params = new URLSearchParams({
      lat: location.lat.toFixed(6),
      lon: location.lng.toFixed(6),
      limit: '50',
      radius: String(radiusKm),
      layer: 'house',
      // 固定返回当地名称，否则会随浏览器的 Accept-Language 变成英文等其他语言
      lang: 'default',
    });
    PHOTON_TAG_FILTERS[type].forEach((tag) => params.append('osm_tag', tag));
    try {
      const data = await fetchJson(
        `${PHOTON_REVERSE_URL}?${params}`,
        {},
        budgetedTimeout(deadline, 2500),
      );
      return (Array.isArray(data.features) ? data.features : [])
        .map(fromPhotonFeature)
        .filter(Boolean);
    } catch (error) {
      if (!parent?.aborted && useDefaultFetch) {
        photonCooldownUntil = Date.now() + COOLDOWN_MS;
      }
      throw error;
    }
  }

  function buildOverpassQuery(location, type, radiusKm) {
    const lat = location.lat.toFixed(6);
    const lng = location.lng.toFixed(6);
    const around = `(around:${Math.min(Math.round(radiusKm * 1000), 800)},${lat},${lng})`;
    const hn = '["addr:housenumber"]';
    let body;
    if (type === 'residential') {
      body = `nwr${hn}["building"~"^(${RESIDENTIAL_BUILDINGS.join('|')})$"]${around};
                node${hn}[!"building"][!"shop"][!"amenity"][!"office"][!"tourism"][!"craft"]${around};`;
    } else if (type === 'commercial') {
      body =
        ['shop', 'office', 'craft'].map((k) => `nwr${hn}["${k}"]${around};`).join('') +
        `nwr${hn}["amenity"~"^(${COMMERCIAL_AMENITIES.join('|')})$"]${around};` +
        `nwr${hn}["tourism"~"^(${COMMERCIAL_TOURISM.join('|')})$"]${around};` +
        `nwr${hn}["building"~"^(${COMMERCIAL_BUILDINGS.join('|')})$"]${around};`;
    } else {
      body = `nwr${hn}${around};`;
    }
    const admin = `is_in(${lat},${lng})->.a;area.a["boundary"="administrative"]["admin_level"~"^(2|3|4|5|6|7|8)$"];out tags;`;
    return `[out:json][timeout:6];${admin}(${body});out center tags 40;`;
  }

  async function searchOverpass(location, type, radiusKm, deadline, errors) {
    const query = buildOverpassQuery(location, type, radiusKm);
    for (const endpoint of OVERPASS_ENDPOINTS) {
      if (budgetedTimeout(deadline, 4000) < 1500) break;
      try {
        const data = await fetchJson(
          endpoint,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
            body: 'data=' + encodeURIComponent(query),
          },
          budgetedTimeout(deadline, 4000),
        );
        const elements = Array.isArray(data.elements) ? data.elements : [];
        const areaContext = extractOverpassAreaContext(elements);
        return elements
          .filter((el) => el && el.type !== 'area')
          .map((el) => fromOverpassElement(el, areaContext))
          .filter(Boolean);
      } catch (error) {
        if (parent?.aborted) throw error;
        errors.push(`overpass(${new URL(endpoint).host}): ${error.message}`);
      }
    }
    throw new Error('所有 Overpass 节点均不可用');
  }

  function extractCityDistrict(country, parts, a) {
    if (country === 'CN') {
      return [a.city_district, a.district, a.county, a.city].find(
        (name) =>
          name &&
          (CN_DISTRICT_PATTERN.test(name) ||
            (/市$/.test(name) && name !== parts.city && name !== parts.state)),
      );
    }
    if (country === 'KR') {
      return a.borough || a.county || a.city_district;
    }
    return undefined;
  }

  async function fillFromNominatim(candidate, country, deadline, errors) {
    if (useDefaultFetch && Date.now() < nominatimCooldownUntil) return false;
    // accept-language 传一个不匹配任何语言的值，Nominatim 会回退到当地名称（与 Photon 的 lang=default 一致）
    const url = `${NOMINATIM_REVERSE_URL}?format=json&lat=${candidate.lat}&lon=${candidate.lng}&zoom=18&addressdetails=1&accept-language=default`;
    try {
      await reserveReverseSlot(parent, deadline);
      const data = await fetchJson(url, {}, budgetedTimeout(deadline, 1500));
      const a = data.address || {};
      const p = candidate.parts;
      p.cityDistrict = p.cityDistrict || extractCityDistrict(country, p, a);
      const nominatimCity = a.city || a.town || a.village || a.municipality;
      // 中国的 Nominatim city 常常其实是区，不能当作城市
      if (!(country === 'CN' && CN_DISTRICT_PATTERN.test(nominatimCity || ''))) {
        p.city = p.city || nominatimCity;
      }
      p.district = p.district || a.city_district || a.suburb;
      p.county = p.county || a.county;
      p.state = p.state || a.state || a.province;
      p.postcode = p.postcode || a.postcode;
      // 日本：町丁目缺失或只有"N丁目"时，用 Nominatim 的完整町丁目名替换
      if (country === 'JP' && (!p.locality || JP_BARE_CHOME.test(p.locality))) {
        const chome = a.neighbourhood || a.quarter;
        if (chome && !JP_BARE_CHOME.test(chome)) p.locality = chome;
      }
      p.locality = p.locality || a.neighbourhood || a.quarter;
      // 香港：三大区域在 region 或 city_district 中，分区有时在 suburb/town 中，留给 normalizeHongKong 判断
      if (country === 'HK') {
        p.hkHints = [a.city_district, a.region, a.suburb, a.town].filter(Boolean);
      }
      candidate.countryCode = candidate.countryCode || a.country_code;
      return true;
    } catch (error) {
      if (parent?.aborted) throw error;
      if (useDefaultFetch) nominatimCooldownUntil = Date.now() + COOLDOWN_MS;
      errors.push(`nominatim: ${error.message}`);
      return false;
    }
  }
  return { searchPhoton, searchOverpass, fillFromNominatim, budgetedTimeout };
}
