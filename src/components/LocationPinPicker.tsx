import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useMapsLibrary } from '@vis.gl/react-google-maps';
import {
  MapPin,
  ShieldCheck,
  ShieldAlert,
  Navigation,
  Loader2,
  X,
  Search,
  Camera,
  RefreshCw,
} from 'lucide-react';
import { VerifiedLocation } from '../types';
import {
  DeviceGpsReading,
  ExifGpsResult,
  GeoPoint,
  MAX_VERIFIED_DISTANCE_KM,
  analyzeGeolocationPosition,
  extractImageExifGps,
  verifyLocationPin,
} from '../lib/locationVerification';
import { sounds } from './SoundManager';

interface SelectedPlaceCandidate {
  placeName: string;
  formattedAddress?: string;
  placeId?: string;
  pinCoords: GeoPoint;
}

interface LocationPinPickerProps {
  uploadedImageFile: File | null;
  verifiedLocation: VerifiedLocation | null;
  onVerifiedLocationChange: (loc: VerifiedLocation | null) => void;
  onBlockedStateChange: (blockedReason: string | null) => void;
  onShowToastError: (message: string) => void;
}

function checkAndDispatchQuotaError(err: unknown) {
  const msg = String(err instanceof Error ? err.message : err || '');
  if (
    /OverQuotaMapError|QuotaExceeded|RESOURCE_EXHAUSTED|OVER_QUERY_LIMIT|429/i.test(msg)
  ) {
    window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
  }
}

export default function LocationPinPicker({
  uploadedImageFile,
  verifiedLocation,
  onVerifiedLocationChange,
  onBlockedStateChange,
  onShowToastError,
}: LocationPinPickerProps) {
  const placesLib = useMapsLibrary('places');

  const [isExpanded, setIsExpanded] = useState(false);
  const [query, setQuery] = useState('');
  const [suggestions, setSuggestions] = useState<google.maps.places.AutocompleteSuggestion[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);

  const [deviceGps, setDeviceGps] = useState<DeviceGpsReading | null>(null);
  const [isLocating, setIsLocating] = useState(false);
  const [gpsError, setGpsError] = useState<string | null>(null);

  const [exifResult, setExifResult] = useState<ExifGpsResult | null>(null);
  const [selectedCandidate, setSelectedCandidate] = useState<SelectedPlaceCandidate | null>(null);
  const [verificationError, setVerificationError] = useState<string | null>(null);

  const sessionTokenRef = useRef<google.maps.places.AutocompleteSessionToken | null>(null);
  const lastFetchedKeyRef = useRef<string | null>(null);
  const prevGpsRef = useRef<DeviceGpsReading | null>(null);

  // Store latest callbacks in refs to avoid unstable useEffect dependencies
  const onVerifiedLocationChangeRef = useRef(onVerifiedLocationChange);
  const onBlockedStateChangeRef = useRef(onBlockedStateChange);
  const onShowToastErrorRef = useRef(onShowToastError);

  useEffect(() => {
    onVerifiedLocationChangeRef.current = onVerifiedLocationChange;
    onBlockedStateChangeRef.current = onBlockedStateChange;
    onShowToastErrorRef.current = onShowToastError;
  });

  // Parse JPEG EXIF GPS whenever a photo file is uploaded/changed
  useEffect(() => {
    let cancelled = false;
    if (!uploadedImageFile) {
      setExifResult(null);
      return;
    }
    extractImageExifGps(uploadedImageFile).then((res) => {
      if (!cancelled) {
        setExifResult(res);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [uploadedImageFile]);

  // Capture real-time device GPS with explicit user action
  const captureDeviceGps = useCallback(() => {
    if (!navigator.geolocation) {
      const msg = 'Your browser does not support real-time GPS geolocation.';
      setGpsError(msg);
      onShowToastErrorRef.current(msg);
      return;
    }

    setIsLocating(true);
    setGpsError(null);

    navigator.geolocation.getCurrentPosition(
      (position) => {
        const reading = analyzeGeolocationPosition(position, prevGpsRef.current);
        prevGpsRef.current = reading;
        setDeviceGps(reading);
        setIsLocating(false);

        if (reading.mockFlagDetected) {
          const msg = `Mock GPS detected: ${reading.mockReasons[0]}`;
          setGpsError(msg);
          onShowToastErrorRef.current(msg);
          sounds.playError();
        } else {
          sounds.playTick();
        }
      },
      (err) => {
        setIsLocating(false);
        const msg =
          err.code === err.PERMISSION_DENIED
            ? 'Location permission denied. Allow GPS access in your browser to attach a verified location pin.'
            : err.code === err.TIMEOUT
            ? 'GPS signal timed out. Please try refreshing your location.'
            : 'Unable to determine real-time GPS coordinates.';
        setGpsError(msg);
        onShowToastErrorRef.current(msg);
        sounds.playError();
      },
      {
        enableHighAccuracy: true,
        timeout: 12000,
        maximumAge: 0,
      }
    );
  }, []);

  // Re-run verification whenever candidate place, live GPS, or uploaded photo EXIF changes
  useEffect(() => {
    if (!selectedCandidate) {
      setVerificationError(null);
      onBlockedStateChangeRef.current(null);
      return;
    }

    const outcome = verifyLocationPin({
      placeName: selectedCandidate.placeName,
      formattedAddress: selectedCandidate.formattedAddress,
      placeId: selectedCandidate.placeId,
      pinCoords: selectedCandidate.pinCoords,
      deviceGps,
      exifResult,
      maxDistanceKm: MAX_VERIFIED_DISTANCE_KM,
    });

    if (outcome.allowed && outcome.verifiedLocation) {
      setVerificationError(null);
      onBlockedStateChangeRef.current(null);
      onVerifiedLocationChangeRef.current(outcome.verifiedLocation);
      sounds.playSelect();
    } else {
      const reason = outcome.reason || 'Location pin failed anti-spoofing verification.';
      setVerificationError(reason);
      onVerifiedLocationChangeRef.current(null);
      onBlockedStateChangeRef.current(reason);
      onShowToastErrorRef.current(reason);
      sounds.playError();
    }
  }, [selectedCandidate, deviceGps, exifResult]);

  // Debounced Places API (New) AutocompleteSuggestion fetch with session token & deduplication
  const trimmedQuery = query.trim();
  const biasKey = deviceGps
    ? `${deviceGps.lat.toFixed(2)},${deviceGps.lng.toFixed(2)}`
    : '';

  useEffect(() => {
    if (!isExpanded || !placesLib) return;

    if (trimmedQuery.length < 2) {
      lastFetchedKeyRef.current = null;
      setSuggestions((prev) => (prev.length > 0 ? [] : prev));
      setSearchError(null);
      setIsSearching(false);
      return;
    }

    const requestKey = `${trimmedQuery}::${biasKey}::${retryCount}`;
    if (lastFetchedKeyRef.current === requestKey) return;

    let cancelled = false;
    let completed = false;

    const timerId = window.setTimeout(() => {
      if (cancelled) return;
      lastFetchedKeyRef.current = requestKey;

      const { AutocompleteSessionToken, AutocompleteSuggestion } = placesLib;
      if (!sessionTokenRef.current) {
        sessionTokenRef.current = new AutocompleteSessionToken();
      }

      const request: google.maps.places.AutocompleteRequest = {
        input: trimmedQuery,
        sessionToken: sessionTokenRef.current,
      };

      if (deviceGps && !deviceGps.mockFlagDetected) {
        request.locationBias = {
          center: { lat: deviceGps.lat, lng: deviceGps.lng },
          radius: MAX_VERIFIED_DISTANCE_KM * 1000,
        };
      }

      setIsSearching(true);
      setSearchError(null);

      AutocompleteSuggestion.fetchAutocompleteSuggestions(request)
        .then((res) => {
          if (cancelled) return;
          completed = true;
          setSuggestions(res.suggestions || []);
          setIsSearching(false);
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          completed = true;
          setSuggestions([]);
          setIsSearching(false);
          checkAndDispatchQuotaError(err);
          setSearchError('Could not load place suggestions right now.');
        });
    }, 280);

    return () => {
      cancelled = true;
      window.clearTimeout(timerId);
      if (!completed) {
        if (lastFetchedKeyRef.current === requestKey) {
          lastFetchedKeyRef.current = null;
        }
        setIsSearching(false);
      }
    };
  }, [isExpanded, placesLib, trimmedQuery, biasKey, retryCount, deviceGps]);

  const resetSession = useCallback(() => {
    sessionTokenRef.current = null;
    lastFetchedKeyRef.current = null;
    setSuggestions([]);
    setSearchError(null);
    setIsSearching(false);
  }, []);

  const handleSelectSuggestion = useCallback(
    async (suggestion: google.maps.places.AutocompleteSuggestion) => {
      if (!placesLib || !suggestion.placePrediction) return;

      const place = suggestion.placePrediction.toPlace();
      try {
        await place.fetchFields({
          fields: ['displayName', 'formattedAddress', 'location'],
        });

        const loc = place.location;
        if (!loc) {
          onShowToastErrorRef.current('Selected place has no geographic coordinates to verify.');
          return;
        }

        const pinCoords: GeoPoint = {
          lat: typeof loc.lat === 'function' ? loc.lat() : Number(loc.lat),
          lng: typeof loc.lng === 'function' ? loc.lng() : Number(loc.lng),
        };

        const placeName =
          place.displayName || suggestion.placePrediction.text?.text || 'Selected Place';

        setQuery('');
        resetSession();
        setSelectedCandidate({
          placeName,
          formattedAddress: place.formattedAddress || undefined,
          placeId: place.id || suggestion.placePrediction.placeId || undefined,
          pinCoords,
        });

        if (!deviceGps && !isLocating) {
          captureDeviceGps();
        }
      } catch (err: unknown) {
        checkAndDispatchQuotaError(err);
        onShowToastErrorRef.current('Unable to fetch coordinates for that location.');
      }
    },
    [placesLib, resetSession, deviceGps, isLocating, captureDeviceGps]
  );

  const handleClearPin = () => {
    sounds.playTick();
    setSelectedCandidate(null);
    setVerificationError(null);
    setQuery('');
    resetSession();
    onVerifiedLocationChange(null);
    onBlockedStateChange(null);
  };

  return (
    <div className="bg-pink-50/60 border-2 border-pink-200 rounded-2xl p-3.5 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <div className="w-7 h-7 rounded-full bg-gradient-to-tr from-pink-500 to-rose-400 text-white flex items-center justify-center shrink-0 shadow-xs">
            <MapPin className="w-3.5 h-3.5" />
          </div>
          <div>
            <p className="text-xs font-extrabold text-gray-900 flex items-center gap-1.5">
              <span>Verified Location Pin</span>
              <span className="text-[9px] font-bold bg-emerald-100 text-emerald-700 px-1.5 py-0.5 rounded-full">
                Anti-Spoof
              </span>
            </p>
            <p className="text-[10px] text-gray-500 font-medium">
              Checked against real-time GPS (&le;{MAX_VERIFIED_DISTANCE_KM} km) &amp; photo EXIF
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => {
            sounds.playTick();
            const next = !isExpanded;
            setIsExpanded(next);
            if (next && !deviceGps && !isLocating) {
              captureDeviceGps();
            }
            if (!next) {
              handleClearPin();
            }
          }}
          className={`text-[10px] font-bold px-3 py-1 rounded-full transition-all cursor-pointer shrink-0 ${
            isExpanded
              ? 'bg-white border border-pink-200 text-pink-600 hover:bg-pink-100'
              : 'bg-gradient-to-r from-pink-500 to-rose-400 text-white shadow-xs hover:from-pink-600 hover:to-rose-500'
          }`}
        >
          {isExpanded ? 'Remove Pin' : '+ Attach Pin'}
        </button>
      </div>

      {isExpanded && (
        <div className="space-y-2.5 pt-1 border-t border-pink-100">
          {/* Real-time GPS Status Row */}
          <div className="flex items-center justify-between gap-2 bg-white/90 border border-pink-100 rounded-xl px-3 py-2 text-[11px]">
            <div className="flex items-center gap-2 min-w-0">
              {isLocating ? (
                <Loader2 className="w-3.5 h-3.5 text-pink-500 animate-spin shrink-0" />
              ) : deviceGps && !deviceGps.mockFlagDetected ? (
                <Navigation className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
              ) : (
                <ShieldAlert className="w-3.5 h-3.5 text-amber-500 shrink-0" />
              )}
              <span className="truncate font-semibold text-gray-700">
                {isLocating
                  ? 'Acquiring real-time GPS coordinates...'
                  : deviceGps && !deviceGps.mockFlagDetected
                  ? `GPS locked (±${Math.round(deviceGps.accuracy)}m accuracy)`
                  : gpsError || 'Real-time GPS required to verify location'}
              </span>
            </div>

            <button
              type="button"
              onClick={captureDeviceGps}
              disabled={isLocating}
              className="inline-flex items-center gap-1 text-[10px] font-bold text-pink-600 hover:text-pink-700 cursor-pointer shrink-0 disabled:opacity-50"
            >
              <RefreshCw className={`w-3 h-3 ${isLocating ? 'animate-spin' : ''}`} />
              <span>{deviceGps ? 'Refresh' : 'Enable GPS'}</span>
            </button>
          </div>

          {/* EXIF Metadata Status (shown when a photo file is uploaded) */}
          {uploadedImageFile && exifResult && (
            <div className="flex items-center gap-2 bg-white/80 border border-pink-100 rounded-xl px-3 py-1.5 text-[10px] font-semibold text-gray-600">
              <Camera className="w-3.5 h-3.5 text-pink-500 shrink-0" />
              <span className="truncate">
                {exifResult.hasExifGps
                  ? 'Photo EXIF GPS detected — will cross-verify against pinned place.'
                  : exifResult.note}
              </span>
            </div>
          )}

          {/* Place Search Autocomplete Input (Google Places API New) */}
          <div className="relative">
            <div className="relative flex items-center">
              <Search className="w-3.5 h-3.5 text-pink-400 absolute left-3 pointer-events-none" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={
                  placesLib
                    ? 'Search a nearby place, cafe, landmark, or city...'
                    : 'Loading Google Places search...'
                }
                disabled={!placesLib}
                className="w-full bg-white border border-pink-200 focus:border-pink-400 focus:ring-2 focus:ring-pink-200/50 rounded-full pl-8 pr-8 py-2 text-xs text-gray-800 placeholder-pink-300 focus:outline-none transition-all disabled:opacity-60"
              />
              {isSearching && (
                <Loader2 className="w-3.5 h-3.5 text-pink-400 animate-spin absolute right-3" />
              )}
            </div>

            {searchError && (
              <div className="mt-1.5 flex items-center justify-between text-[10px] text-rose-600 bg-rose-50 border border-rose-200 rounded-xl px-3 py-1.5">
                <span>{searchError}</span>
                <button
                  type="button"
                  onClick={() => {
                    lastFetchedKeyRef.current = null;
                    setRetryCount((c) => c + 1);
                  }}
                  className="font-bold underline cursor-pointer"
                >
                  Retry
                </button>
              </div>
            )}

            {suggestions.length > 0 && (
              <ul className="mt-1.5 bg-white border border-pink-200 rounded-2xl shadow-lg max-h-44 overflow-y-auto divide-y divide-pink-50 z-30 relative">
                {suggestions.map((suggestion) => {
                  const pred = suggestion.placePrediction;
                  if (!pred) return null;
                  return (
                    <li key={pred.placeId || pred.text.text}>
                      <button
                        type="button"
                        onClick={() => void handleSelectSuggestion(suggestion)}
                        className="w-full text-left px-3.5 py-2 hover:bg-pink-50 transition-colors flex items-center gap-2 cursor-pointer"
                      >
                        <MapPin className="w-3.5 h-3.5 text-pink-500 shrink-0" />
                        <span className="text-xs font-semibold text-gray-800 truncate">
                          {pred.text.text}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Verified Shield Result */}
          {verifiedLocation && !verificationError && (
            <div className="flex items-center justify-between gap-2 bg-emerald-50 border border-emerald-200 rounded-2xl px-3.5 py-2.5 text-emerald-900">
              <div className="flex items-start gap-2 min-w-0">
                <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <p className="text-xs font-extrabold truncate flex items-center gap-1.5">
                    <span>{verifiedLocation.placeName}</span>
                    <span className="text-[9px] font-bold bg-emerald-600 text-white px-1.5 py-0.5 rounded-full shrink-0">
                      Location Verified
                    </span>
                  </p>
                  <p className="text-[10px] text-emerald-700 font-medium">
                    Verified {verifiedLocation.distanceKm.toFixed(1)} km from your live GPS
                    {verifiedLocation.exifMatched ? ' • Photo EXIF matched' : ''}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={handleClearPin}
                className="text-emerald-600 hover:text-rose-600 p-1 rounded-full cursor-pointer shrink-0"
                title="Clear location pin"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Spoofing / Distance Blocked State */}
          {verificationError && (
            <div className="flex items-start justify-between gap-2 bg-rose-50 border border-rose-300 rounded-2xl px-3.5 py-2.5 text-rose-900">
              <div className="flex items-start gap-2 min-w-0">
                <ShieldAlert className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                <div className="text-[11px] font-semibold leading-snug">
                  <span className="font-extrabold block text-rose-700">
                    Location Pin Blocked
                  </span>
                  <span>{verificationError}</span>
                </div>
              </div>
              <button
                type="button"
                onClick={handleClearPin}
                className="text-rose-500 hover:text-rose-700 p-1 rounded-full cursor-pointer shrink-0"
                title="Dismiss blocked location"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
