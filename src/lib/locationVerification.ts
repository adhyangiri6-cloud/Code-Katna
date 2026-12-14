import { VerifiedLocation } from '../types';

export const MAX_VERIFIED_DISTANCE_KM = 50;

export interface GeoPoint {
  lat: number;
  lng: number;
}

export interface DeviceGpsReading extends GeoPoint {
  accuracy: number;
  altitude: number | null;
  speed: number | null;
  timestamp: number;
  mockFlagDetected: boolean;
  mockReasons: string[];
}

export interface ExifGpsResult {
  checked: boolean;
  hasExifGps: boolean;
  lat?: number;
  lng?: number;
  note: string;
}

export interface LocationVerificationOutcome {
  allowed: boolean;
  reason?: string;
  code?: 'DISTANCE_EXCEEDED' | 'MOCK_LOCATION_DETECTED' | 'EXIF_MISMATCH' | 'GPS_REQUIRED';
  distanceKm?: number;
  exifDistanceKm?: number;
  verifiedLocation?: VerifiedLocation;
}

/**
 * Exact Haversine great-circle distance between two WGS84 coordinates in kilometers.
 */
export function calculateHaversineDistanceKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const EARTH_RADIUS_KM = 6371.0088;
  const toRad = (deg: number) => (deg * Math.PI) / 180;

  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const radLat1 = toRad(lat1);
  const radLat2 = toRad(lat2);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(radLat1) * Math.cos(radLat2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(EARTH_RADIUS_KM * c * 100) / 100;
}

/**
 * Inspect a browser GeolocationPosition for spoofing or mock-location signals.
 */
export function analyzeGeolocationPosition(
  position: GeolocationPosition,
  previousReading?: DeviceGpsReading | null
): DeviceGpsReading {
  const coords = position.coords as GeolocationCoordinates & {
    mocked?: boolean;
    isFromMockProvider?: boolean;
  };
  const lat = coords.latitude;
  const lng = coords.longitude;
  const accuracy = coords.accuracy;
  const timestamp = position.timestamp || Date.now();
  const mockReasons: string[] = [];

  // 1. Explicit mock provider flags exposed by some mobile WebViews / wrappers
  if (coords.mocked === true || coords.isFromMockProvider === true) {
    mockReasons.push('Device reported a mock location provider flag.');
  }

  // 2. Invalid or Null-Island (0, 0) coordinates
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    Math.abs(lat) > 90 ||
    Math.abs(lng) > 180 ||
    (Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001)
  ) {
    mockReasons.push('Invalid or default (0, 0) GPS coordinates detected.');
  }

  // 3. Impossible zero or negative GPS accuracy (real GNSS receivers cannot report <= 0m error)
  if (!Number.isFinite(accuracy) || accuracy <= 0) {
    mockReasons.push('Unrealistic 0m GPS accuracy signal (mock-location indicator).');
  }

  // 4. Suspiciously exact integer coordinates with artificially ultra-tight accuracy
  if (
    Number.isInteger(lat) &&
    Number.isInteger(lng) &&
    accuracy <= 5
  ) {
    mockReasons.push('Synthetic integer coordinates detected.');
  }

  // 5. Impossible teleportation jump compared to a recent reading in the same session
  if (previousReading && timestamp > previousReading.timestamp) {
    const dtHours = (timestamp - previousReading.timestamp) / (1000 * 60 * 60);
    if (dtHours > 0 && dtHours < 0.25) {
      const jumpKm = calculateHaversineDistanceKm(
        previousReading.lat,
        previousReading.lng,
        lat,
        lng
      );
      const speedKmh = jumpKm / dtHours;
      if (jumpKm > 25 && speedKmh > 1200) {
        mockReasons.push(
          `Impossible location jump detected (${jumpKm.toFixed(1)} km in ${(dtHours * 60).toFixed(1)} min).`
        );
      }
    }
  }

  return {
    lat,
    lng,
    accuracy,
    altitude: coords.altitude,
    speed: coords.speed,
    timestamp,
    mockFlagDetected: mockReasons.length > 0,
    mockReasons,
  };
}

function readRational(view: DataView, offset: number, littleEndian: boolean): number {
  if (offset + 8 > view.byteLength) return NaN;
  const num = view.getUint32(offset, littleEndian);
  const den = view.getUint32(offset + 4, littleEndian);
  if (den === 0) return NaN;
  return num / den;
}

function readGpsDms(view: DataView, offset: number, littleEndian: boolean): number | null {
  const deg = readRational(view, offset, littleEndian);
  const min = readRational(view, offset + 8, littleEndian);
  const sec = readRational(view, offset + 16, littleEndian);
  if (!Number.isFinite(deg) || !Number.isFinite(min) || !Number.isFinite(sec)) {
    return null;
  }
  return deg + min / 60 + sec / 3600;
}

/**
 * Zero-dependency client-side JPEG EXIF GPS metadata extractor.
 * Reads APP1 -> Exif -> TIFF -> GPS IFD (0x8825) tags to verify image authenticity.
 */
export async function extractImageExifGps(file: File): Promise<ExifGpsResult> {
  try {
    if (!file.type.startsWith('image/')) {
      return {
        checked: false,
        hasExifGps: false,
        note: 'Non-image file (no EXIF GPS metadata).',
      };
    }

    // Read up to first 256 KB where JPEG EXIF APP1 segments live
    const slice = file.slice(0, 262144);
    const buffer = await slice.arrayBuffer();
    const view = new DataView(buffer);

    if (view.byteLength < 12 || view.getUint16(0, false) !== 0xffd8) {
      return {
        checked: true,
        hasExifGps: false,
        note: 'No JPEG EXIF GPS tags present in uploaded image.',
      };
    }

    let offset = 2;
    while (offset + 4 <= view.byteLength) {
      if (view.getUint8(offset) !== 0xff) break;
      const marker = view.getUint8(offset + 1);
      offset += 2;

      // Start of Scan or End of Image -> stop looking for metadata segments
      if (marker === 0xda || marker === 0xd9) break;
      if (offset + 2 > view.byteLength) break;

      const segmentLength = view.getUint16(offset, false);
      if (segmentLength < 2 || offset + segmentLength > view.byteLength) break;

      // APP1 marker (0xE1) with "Exif\0\0"
      if (marker === 0xe1 && segmentLength > 10) {
        const isExif =
          view.getUint32(offset + 2, false) === 0x45786966 && // "Exif"
          view.getUint16(offset + 6, false) === 0x0000;

        if (isExif) {
          const tiffStart = offset + 8;
          if (tiffStart + 8 > view.byteLength) break;

          const endianMarker = view.getUint16(tiffStart, false);
          const littleEndian = endianMarker === 0x4949; // "II"
          if (!littleEndian && endianMarker !== 0x4d4d) break; // "MM"
          if (view.getUint16(tiffStart + 2, littleEndian) !== 0x002a) break;

          const ifd0Offset = view.getUint32(tiffStart + 4, littleEndian);
          const ifd0Start = tiffStart + ifd0Offset;
          if (ifd0Start + 2 > view.byteLength) break;

          const numEntries = view.getUint16(ifd0Start, littleEndian);
          let gpsIfdOffset: number | null = null;

          for (let i = 0; i < numEntries; i++) {
            const entryOffset = ifd0Start + 2 + i * 12;
            if (entryOffset + 12 > view.byteLength) break;
            const tag = view.getUint16(entryOffset, littleEndian);
            if (tag === 0x8825) {
              gpsIfdOffset = view.getUint32(entryOffset + 8, littleEndian);
              break;
            }
          }

          if (gpsIfdOffset !== null) {
            const gpsStart = tiffStart + gpsIfdOffset;
            if (gpsStart + 2 <= view.byteLength) {
              const gpsEntries = view.getUint16(gpsStart, littleEndian);
              let latRef = 'N';
              let lngRef = 'E';
              let latVal: number | null = null;
              let lngVal: number | null = null;

              for (let i = 0; i < gpsEntries; i++) {
                const entry = gpsStart + 2 + i * 12;
                if (entry + 12 > view.byteLength) break;
                const tag = view.getUint16(entry, littleEndian);

                if (tag === 0x0001) {
                  const charCode = view.getUint8(entry + 8);
                  if (charCode === 83 || charCode === 115) latRef = 'S';
                  else latRef = 'N';
                } else if (tag === 0x0002) {
                  const valOffset = tiffStart + view.getUint32(entry + 8, littleEndian);
                  latVal = readGpsDms(view, valOffset, littleEndian);
                } else if (tag === 0x0003) {
                  const charCode = view.getUint8(entry + 8);
                  if (charCode === 87 || charCode === 119) lngRef = 'W';
                  else lngRef = 'E';
                } else if (tag === 0x0004) {
                  const valOffset = tiffStart + view.getUint32(entry + 8, littleEndian);
                  lngVal = readGpsDms(view, valOffset, littleEndian);
                }
              }

              if (latVal !== null && lngVal !== null) {
                const signedLat = latRef === 'S' ? -Math.abs(latVal) : Math.abs(latVal);
                const signedLng = lngRef === 'W' ? -Math.abs(lngVal) : Math.abs(lngVal);

                if (
                  Number.isFinite(signedLat) &&
                  Number.isFinite(signedLng) &&
                  Math.abs(signedLat) <= 90 &&
                  Math.abs(signedLng) <= 180
                ) {
                  return {
                    checked: true,
                    hasExifGps: true,
                    lat: signedLat,
                    lng: signedLng,
                    note: 'Image EXIF GPS metadata extracted and verified.',
                  };
                }
              }
            }
          }
        }
      }

      offset += segmentLength;
    }

    return {
      checked: true,
      hasExifGps: false,
      note: 'Image checked — no embedded EXIF GPS coordinates found.',
    };
  } catch {
    return {
      checked: true,
      hasExifGps: false,
      note: 'Image metadata checked (no readable EXIF GPS tags).',
    };
  }
}

/**
 * Verifies a selected location pin against the user's live GPS and optional photo EXIF GPS.
 */
export function verifyLocationPin(params: {
  placeName: string;
  formattedAddress?: string;
  placeId?: string;
  pinCoords: GeoPoint;
  deviceGps: DeviceGpsReading | null;
  exifResult?: ExifGpsResult | null;
  maxDistanceKm?: number;
}): LocationVerificationOutcome {
  const maxKm = params.maxDistanceKm ?? MAX_VERIFIED_DISTANCE_KM;

  if (!params.deviceGps) {
    return {
      allowed: false,
      code: 'GPS_REQUIRED',
      reason: 'Enable real-time device GPS access to verify and attach a location pin.',
    };
  }

  if (params.deviceGps.mockFlagDetected) {
    return {
      allowed: false,
      code: 'MOCK_LOCATION_DETECTED',
      reason: `Location pin blocked: ${params.deviceGps.mockReasons[0] || 'Mock or spoofed GPS signal detected.'}`,
    };
  }

  const distanceKm = calculateHaversineDistanceKm(
    params.deviceGps.lat,
    params.deviceGps.lng,
    params.pinCoords.lat,
    params.pinCoords.lng
  );

  if (distanceKm > maxKm) {
    return {
      allowed: false,
      code: 'DISTANCE_EXCEEDED',
      distanceKm,
      reason: `Spoofed location blocked: "${params.placeName}" is ${distanceKm.toLocaleString()} km away from your real-time GPS (limit: ${maxKm} km).`,
    };
  }

  // If an uploaded image contains EXIF GPS metadata, verify it also matches the pinned location
  let exifMatched: boolean | undefined = undefined;
  let exifDistanceKm: number | undefined = undefined;
  if (
    params.exifResult?.hasExifGps &&
    typeof params.exifResult.lat === 'number' &&
    typeof params.exifResult.lng === 'number'
  ) {
    exifDistanceKm = calculateHaversineDistanceKm(
      params.exifResult.lat,
      params.exifResult.lng,
      params.pinCoords.lat,
      params.pinCoords.lng
    );

    if (exifDistanceKm > maxKm) {
      return {
        allowed: false,
        code: 'EXIF_MISMATCH',
        distanceKm,
        exifDistanceKm,
        reason: `Photo EXIF mismatch blocked: Uploaded image GPS metadata is ${exifDistanceKm.toLocaleString()} km away from "${params.placeName}" (limit: ${maxKm} km).`,
      };
    }
    exifMatched = true;
  }

  return {
    allowed: true,
    distanceKm,
    exifDistanceKm,
    verifiedLocation: {
      placeName: params.placeName,
      formattedAddress: params.formattedAddress,
      placeId: params.placeId,
      distanceKm,
      exifChecked: Boolean(params.exifResult?.checked),
      exifMatched,
      exifDistanceKm,
      verified: true,
      verifiedAt: new Date().toISOString(),
    },
  };
}
