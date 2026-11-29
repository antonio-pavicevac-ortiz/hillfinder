"use client";

import { restoreWhenStyleReady } from "./restoreWhenStyleReady";
import { hasRedundantDetour } from "@/lib/map/routeBacktracking";
import { createNavigationPuck } from "@/components/dashboard/map/NavigationPuck";
import { classifySegments } from "@/lib/map/classifySegments";
import { clearRouteLayers } from "@/lib/map/clearRouteLayers";
import {
  DETAIL_ROUTE_ZOOM_THRESHOLD,
  clearOverviewRoute,
  clearRejoinPath,
  drawOverviewRoute,
  drawRejoinPath,
  drawSegments,
} from "@/lib/map/drawRoute";
import {
  fetchDirectionsRoute,
  findBaselineMeters,
  getRouteCoords,
  getRouteDistanceMeters,
  getRouteDurationSeconds,
  getRoutesArray,
} from "@/lib/map/directionsApi";
import { findDownhillNearby } from "@/lib/map/findDownhillNearby";
import { getLocationOnce, setBackgroundLocation, watchLocation } from "@/lib/native/location";
import { addMarkerLabel, createCircleEl, reverseGeocodeName } from "@/lib/map/markerElements";
import { computeRouteStats, scoreEasy, scoreHard } from "@/lib/map/routeDifficulty";
import {
  detourWaypointRings,
  isNearDuplicateRoute,
  isSillyRoute,
  routeLengthMeters,
} from "@/lib/map/routeGeometry";
import { createRouteSweepController } from "@/lib/map/routeSweep";
import { attachTerrainHintsToNavSteps } from "@/lib/map/terrainHints";
import { createTerrainElevationGetter, type TileKey } from "@/lib/map/terrainReady";
import { hasDuplicateCandidate, pickEasyAndHardVariants } from "@/lib/map/variantPicker";
import type { DirectionsApiRoute, Variant, VariantKey } from "@/lib/map/variantTypes";
import { resolveHeading } from "@/lib/navigation/heading";
import { buildNavSteps } from "@/lib/navigation/progress";
import {
  BACK_ON_ROUTE_METERS,
  initialOffRouteState,
  nextOffRouteState,
} from "@/lib/navigation/offRoute";
import { findRejoinPoint, snapPointToRoute } from "@/lib/navigation/routeSnap";
import type { SaveRoutePayload, SavedRouteRecord } from "@/types/saved-route";

import mapboxgl from "mapbox-gl";
import { useEffect, useMemo, useRef, type MutableRefObject } from "react";
import { toast } from "sonner";
const MAPBOX_TOKEN = process.env.NEXT_PUBLIC_MAPBOX_TOKEN;

// Tapping Start farther than this from the route's start guides the rider there first
const HEAD_TO_START_METERS = 100;
// Close enough to the start to begin the route's own guidance
const REACHED_START_METERS = 25;
// Coarser than this, the reading is a guess from the network (desktops without Location
// Services can be a town away), not the rider's position
const APPROXIMATE_LOCATION_METERS = 1000;
// Before a route exists, a newer reading this far from the start moves the start to it
const START_REFRESH_METERS = 50;
// A start farther than this from the rider gets a Start label, and the rider a You marker, so
// the start isn't mistaken for where they are. Closer than this is within GPS wobble
const START_APART_METERS = 30;
// How long a finger rests on the map before the Start here / Go here menu opens
const LONG_PRESS_MS = 500;
// A press that drifts further than this is a pan, not a long press
const LONG_PRESS_SLOP_PX = 8;

if (MAPBOX_TOKEN) {
  mapboxgl.accessToken = MAPBOX_TOKEN;
} else if (!mapboxgl.accessToken) {
  console.warn("[DashboardMap] Missing NEXT_PUBLIC_MAPBOX_TOKEN — Mapbox may not initialize");
}

type Destination = { lat: number; lng: number; name?: string };

const MOBILE_ROUTE_PADDING = {
  top: 320,
  right: 72,
  bottom: 170,
  left: 44,
};

const DESKTOP_ROUTE_PADDING = {
  top: 320,
  right: 72,
  bottom: 170,
  left: 72,
};

export default function DashboardMap({
  destination,
  clearRouteNonce,
  onRouteDrawn,
  onRouteFailed,
  onDestinationPicked,
  routeRequestNonce,
  routeActive,
  onFromPicked,
  fromLocation,
  startPinned = false,
  recenterNonce,
  onManualMapMove,
  routeAlternativesNonce,
  selectedVariant,
  onVariantsReady,
  onVariantSelected,
  clearDestinationNonce,
  onRouteBusyChange,
  onRouteReady,
  savedRouteToLoad,
  onSavedRouteNeedsRegeneration,
  onSavedRouteLoaded,
  canAcceptDestination,
  findDownhillNonce,
  onNavigationLocationChange,
  onOffRouteChange,
  onHeadToStartChange,
  getMetersToRouteStartRef,
  onLocationApproximateChange,
  onStartDragged,
  onStartPicked,
  rejoinRouteNonce,
  routeOverviewNonce,
  isNavigating,
  onRoutePrepared,
  onVariantsCollapsed,
  theme = "light",
}: {
  destination?: Destination | null;
  clearRouteNonce?: number;
  onRouteDrawn?: () => void;
  onRouteFailed?: (message?: string) => void;
  onDestinationPicked?: (loc: { name: string; lat: number; lng: number }) => void;
  routeRequestNonce?: number;
  routeActive?: boolean;
  onFromPicked?: (loc: { name: string; lat: number; lng: number }) => void;
  fromLocation?: { lat: number; lng: number; name?: string } | null;
  // The rider chose a start (in Plan Your Route), so GPS updates and route resets leave it alone
  startPinned?: boolean;
  recenterNonce?: number;
  onManualMapMove?: () => void;
  routeAlternativesNonce?: number;
  selectedVariant?: VariantKey | null;
  onVariantsReady?: () => void;
  onVariantSelected?: (v: VariantKey) => void;
  clearDestinationNonce?: number;
  onRouteBusyChange?: (busy: boolean) => void;
  onRouteReady?: (route: SaveRoutePayload) => void;
  savedRouteToLoad?: SavedRouteRecord | null;
  onSavedRouteNeedsRegeneration?: (reason: "redundant-detour" | "missing-navigation") => void;
  onSavedRouteLoaded?: (routeId: string) => void;
  canAcceptDestination?: (loc: { lat: number; lng: number }) => boolean;
  findDownhillNonce?: number;
  onNavigationLocationChange?: (loc: { lat: number; lng: number }) => void;
  onOffRouteChange?: (isOffRoute: boolean) => void;
  // Meters left to the start of the route while the rider rides there; null once they reach it
  onHeadToStartChange?: (metersToStart: number | null) => void;
  // Filled in by the map: how far the rider is from the start of the route showing, or null
  // when that isn't reliably known
  getMetersToRouteStartRef?: MutableRefObject<(() => number | null) | null>;
  onLocationApproximateChange?: (isApproximate: boolean) => void;
  // The rider dragged the start marker, choosing the start themselves
  onStartDragged?: () => void;
  // The rider long-pressed the map and chose Start here
  onStartPicked?: (loc: { name: string; lat: number; lng: number }) => void;
  rejoinRouteNonce?: number;
  routeOverviewNonce?: number;
  isNavigating?: boolean;
  onRoutePrepared?: () => void;
  onVariantsCollapsed?: (payload: { selected: VariantKey; message: string }) => void;
  theme?: "light" | "dark";
}) {
  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<mapboxgl.Map | null>(null);
  const onManualMapMoveRef = useRef(onManualMapMove);

  useEffect(() => {
    onManualMapMoveRef.current = onManualMapMove;
  }, [onManualMapMove]);

  const onOffRouteChangeRef = useRef(onOffRouteChange);
  useEffect(() => {
    onOffRouteChangeRef.current = onOffRouteChange;
  }, [onOffRouteChange]);
  const offRouteStateRef = useRef(initialOffRouteState);
  // How far along the route the rider last was while on it, so the way back targets the route
  // ahead of that point rather than a stretch already ridden
  const lastOnRouteSegmentIndexRef = useRef(0);
  const rejoinAbortRef = useRef<AbortController | null>(null);
  const onHeadToStartChangeRef = useRef(onHeadToStartChange);
  useEffect(() => {
    onHeadToStartChangeRef.current = onHeadToStartChange;
  }, [onHeadToStartChange]);
  // Start was tapped away from the route's start, so the rider is riding there first. Off-route
  // and step guidance wait until they arrive
  const headingToStartRef = useRef(false);
  const onLocationApproximateChangeRef = useRef(onLocationApproximateChange);
  const onStartDraggedRef = useRef(onStartDragged);
  const onStartPickedRef = useRef(onStartPicked);
  useEffect(() => {
    onLocationApproximateChangeRef.current = onLocationApproximateChange;
    onStartDraggedRef.current = onStartDragged;
    onStartPickedRef.current = onStartPicked;
  }, [onLocationApproximateChange, onStartDragged, onStartPicked]);
  const placeMenuRef = useRef<mapboxgl.Popup | null>(null);
  const locationApproximateRef = useRef(false);

  function reportLocationAccuracy(accuracyMeters: number) {
    const isApproximate = Number.isFinite(accuracyMeters) && accuracyMeters > APPROXIMATE_LOCATION_METERS;
    if (isApproximate === locationApproximateRef.current) return;
    locationApproximateRef.current = isApproximate;
    onLocationApproximateChangeRef.current?.(isApproximate);
  }

  function clearRejoin(map: mapboxgl.Map) {
    rejoinAbortRef.current?.abort();
    rejoinAbortRef.current = null;
    clearRejoinPath(map);
  }

  // Dashed directions from the rider to a point on the route
  function showWayToRoute(
    map: mapboxgl.Map,
    here: mapboxgl.LngLat,
    target: [number, number],
    onFailed: () => void
  ) {
    clearRejoin(map);
    const controller = new AbortController();
    rejoinAbortRef.current = controller;

    fetchDirectionsRoute({
      from: here,
      to: new mapboxgl.LngLat(target[0], target[1]),
      signal: controller.signal,
    })
      .then((data) => {
        if (controller.signal.aborted) return;
        const path = getRoutesArray(data)[0]?.geometry?.coordinates as [number, number][] | undefined;
        if (!path?.length) return onFailed();

        // Directions end at the nearest road; finish the line on the route itself
        drawRejoinPath(map, [[here.lng, here.lat], ...path, target]);
      })
      .catch((err) => {
        if (err?.name === "AbortError") return;
        console.error("[DashboardMap] way to route failed:", err);
        onFailed();
      });
  }

  const fromMarkerRef = useRef<mapboxgl.Marker | null>(null);
  const destMarkerRef = useRef<mapboxgl.Marker | null>(null);
  const latestDeviceLocationRef = useRef<mapboxgl.LngLat | null>(null);
  const startLabelRef = useRef<HTMLElement | null>(null);
  const youMarkerRef = useRef<mapboxgl.Marker | null>(null);

  const tileCacheRef = useRef<Map<TileKey, Promise<Uint8ClampedArray>>>(new Map());

  const getElevationRef = useRef<
    ((map: mapboxgl.Map, lng: number, lat: number) => Promise<number>) | null
  >(null);

  // Each new route request increments this ID. Any async callback that sees a
  // stale ID knows a newer request has taken over and bails out, preventing an
  // older slower fetch from overwriting a fresher result.
  const routeReqIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const lastGoodDestRef = useRef<mapboxgl.LngLat | null>(null);
  const variantsRef = useRef<{ easy: Variant; hard: Variant } | null>(null);

  const selectedVariantRef = useRef<VariantKey | null>(null);
  const renderedRouteModeRef = useRef<"overview" | "detail" | null>(null);
  const sweepRef = useRef(createRouteSweepController());

  const lastHandledDownhillNonceRef = useRef<number>(0);
  const lastAlternativesFromToRef = useRef<string>("");
  const shownRouteFingerprintsRef = useRef<Set<string>>(new Set());
  const recentDownhillCoordsRef = useRef<[number, number][][]>([]);
  const lastDownhillOriginKeyRef = useRef<string>("");
  const routeActiveRef = useRef(false);
  const isNavigatingRef = useRef(false);
  // Assigned during render so effects in the same commit (such as clearing the route) see it
  const startPinnedRef = useRef(startPinned);
  startPinnedRef.current = startPinned;
  const followCameraPausedUntilRef = useRef(0);
  const previousDeviceLocationRef = useRef<mapboxgl.LngLat | null>(null);

  const TOP_LEFT_CONTROLS_OFFSET_PX = 400;
  const busyReqIdRef = useRef(0);
  const navigationPuckRef = useRef<mapboxgl.Marker | null>(null);
  const lastResolvedHeadingRef = useRef<number | null>(null);
  const smoothedHeadingRef = useRef<number | null>(null);

  // Tracks the latest savedRouteToLoad prop so the map.on("load") handler can
  // restore a session route that arrived before the map was ready.
  const savedRouteToLoadRef = useRef<SavedRouteRecord | null>(savedRouteToLoad ?? null);
  useEffect(() => {
    savedRouteToLoadRef.current = savedRouteToLoad ?? null;
  }, [savedRouteToLoad]);

  function setRouteBusy(busy: boolean, reqId?: number) {
    if (busy) {
      if (typeof reqId === "number") busyReqIdRef.current = reqId;
      onRouteBusyChange?.(true);
      return;
    }

    if (typeof reqId === "number" && busyReqIdRef.current !== reqId) return;

    busyReqIdRef.current = 0;
    onRouteBusyChange?.(false);
  }

  function invalidateRouteNow() {
    const map = mapRef.current;
    if (!map) return;

    abortRef.current?.abort();
    sweepRef.current.clear(map);

    clearOverviewRoute(map);
    clearRouteLayers(map);

    lastGoodDestRef.current = null;
    variantsRef.current = null;
    selectedVariantRef.current = null;
    renderedRouteModeRef.current = null;

    routeReqIdRef.current += 1;
    setRouteBusy(false);
  }

  async function notifyDestinationPicked(lngLat: mapboxgl.LngLat) {
    if (!onDestinationPicked) return;
    const name = await reverseGeocodeName(lngLat.lng, lngLat.lat);
    onDestinationPicked({ name, lat: lngLat.lat, lng: lngLat.lng });
  }

  async function notifyStartPicked(lngLat: mapboxgl.LngLat) {
    const name = await reverseGeocodeName(lngLat.lng, lngLat.lat);
    onStartPickedRef.current?.({ name, lat: lngLat.lat, lng: lngLat.lng });
  }

  function closePlaceMenu() {
    placeMenuRef.current?.remove();
    placeMenuRef.current = null;
  }

  async function notifyFromPicked(lngLat: mapboxgl.LngLat, opts?: { immediateName?: string }) {
    if (!onFromPicked) return;

    const immediateName = opts?.immediateName;
    if (immediateName) {
      onFromPicked({ name: immediateName, lat: lngLat.lat, lng: lngLat.lng });
    }

    const name = await reverseGeocodeName(lngLat.lng, lngLat.lat);
    onFromPicked({ name, lat: lngLat.lat, lng: lngLat.lng });
  }

  // Tells the start apart from the rider once they're in different places. While navigating,
  // the puck is the rider, so only the start's label shows
  function syncStartAndYou(map: mapboxgl.Map) {
    const start = fromMarkerRef.current?.getLngLat();
    const here = latestDeviceLocationRef.current;
    const isApart =
      !!start && !!here && !locationApproximateRef.current && start.distanceTo(here) > START_APART_METERS;

    if (startLabelRef.current) startLabelRef.current.style.display = isApart ? "block" : "none";

    if (!isApart || isNavigatingRef.current) {
      youMarkerRef.current?.remove();
      youMarkerRef.current = null;
      return;
    }

    if (youMarkerRef.current) {
      youMarkerRef.current.setLngLat(here);
      return;
    }

    // The same look as the puck that follows the ride, without its heading arrow
    const el = createNavigationPuck({ showHeading: false });
    addMarkerLabel(el, "You").style.display = "block";
    youMarkerRef.current = new mapboxgl.Marker({ element: el, anchor: "center" }).setLngLat(here).addTo(map);
    el.style.zIndex = "6";
  }

  function ensureFromMarker(map: mapboxgl.Map, lngLat: mapboxgl.LngLatLike) {
    if (fromMarkerRef.current) {
      fromMarkerRef.current.setLngLat(lngLat);
      fromMarkerRef.current.setDraggable(!isNavigatingRef.current);
      fromMarkerRef.current.getElement().style.removeProperty("display");
      fromMarkerRef.current.getElement().style.removeProperty("opacity");
      syncStartAndYou(map);
      return fromMarkerRef.current;
    }

    const el = createCircleEl("#16a34a");
    startLabelRef.current = addMarkerLabel(el, "Start");
    const marker = new mapboxgl.Marker({ element: el, draggable: !isNavigatingRef.current, anchor: "center" })
      .setLngLat(lngLat)
      .addTo(map);

    marker.getElement().style.zIndex = "8";

    marker.on("dragstart", () => invalidateRouteNow());
    marker.on("drag", () => syncStartAndYou(map));

    marker.on("dragend", () => {
      invalidateRouteNow();
      onStartDraggedRef.current?.();

      const from = marker.getLngLat();
      void notifyFromPicked(from);

      const to = destMarkerRef.current?.getLngLat();
      const m = mapRef.current;
      if (!to || !m) return;

      if (routeActiveRef.current) {
        void generateAlternativesBetweenPoints(m, from, to);
      }
    });

    fromMarkerRef.current = marker;
    syncStartAndYou(map);
    return marker;
  }

  function ensureDestMarker(map: mapboxgl.Map, lngLat: mapboxgl.LngLatLike) {
    if (destMarkerRef.current) {
      destMarkerRef.current.setLngLat(lngLat);
      return destMarkerRef.current;
    }

    const el = createCircleEl("#2563eb");
    const marker = new mapboxgl.Marker({ element: el, draggable: false, anchor: "center" })
      .setLngLat(lngLat)
      .addTo(map);

    marker.getElement().style.zIndex = "7";

    destMarkerRef.current = marker;
    return marker;
  }

  function ensureNavigationPuck(map: mapboxgl.Map, lngLat: mapboxgl.LngLatLike) {
    if (navigationPuckRef.current) {
      navigationPuckRef.current.setLngLat(lngLat);
      navigationPuckRef.current.getElement().style.removeProperty("display");
      return navigationPuckRef.current;
    }

    const el = createNavigationPuck();

    const marker = new mapboxgl.Marker({
      element: el,
      anchor: "center",
    })
      .setLngLat(lngLat)
      .addTo(map);

    marker.getElement().style.zIndex = "9";
    marker.getElement().style.removeProperty("display");

    navigationPuckRef.current = marker;
    return marker;
  }

  function restoreFromToCurrentLocation(map: mapboxgl.Map) {
    if (startPinnedRef.current) {
      fromMarkerRef.current?.getElement().style.removeProperty("display");
      fromMarkerRef.current?.getElement().style.removeProperty("opacity");
      fromMarkerRef.current?.setDraggable(true);
      navigationPuckRef.current?.getElement().style.setProperty("display", "none");
      return;
    }

    const latest = latestDeviceLocationRef.current;
    if (!latest) return;

    // Move green marker back to device location
    ensureFromMarker(map, latest);

    // Make sure it's visible
    fromMarkerRef.current?.getElement().style.removeProperty("display");
    fromMarkerRef.current?.getElement().style.removeProperty("opacity");
    fromMarkerRef.current?.setDraggable(true);

    // Hide navigation puck if it exists
    navigationPuckRef.current?.getElement().style.setProperty("display", "none");

    // Sync UI label
    void notifyFromPicked(latest, { immediateName: "Current location" });
  }

  function getActiveVariantCoords() {
    const variants = variantsRef.current;

    if (!variants) return null;

    const activeKey = selectedVariantRef.current ?? "easy";
    const activeVariant = activeKey === "hard" ? variants.hard : variants.easy;
    return activeVariant?.coords ?? null;
  }

  function syncDestinationMarkerToActiveRouteEndpoint(map: mapboxgl.Map, variant?: Variant | null) {
    const coords = variant?.coords ?? getActiveVariantCoords();

    if (!coords?.length) return;
    const endpoint = coords[coords.length - 1];
    if (!endpoint) return;

    ensureDestMarker(map, endpoint);
  }

  async function buildVariant(
    map: mapboxgl.Map,
    coords: [number, number][],
    meta?: {
      distanceMeters?: number;
      durationSeconds?: number;
      baselineDistanceMeters?: number;
      navSteps?: ReturnType<typeof buildNavSteps>;
    }
  ) {
    if (hasRedundantDetour(coords)) {
      throw new Error("Route contains a redundant out-and-back detour");
    }
    const getElevation = getElevationRef.current;
    const elevations = await Promise.all(
      coords.map(([lng, lat]) => (getElevation ? getElevation(map, lng, lat) : Promise.resolve(0)))
    );

    const segments = classifySegments(elevations, coords);
    const stats = computeRouteStats(elevations);

    const geomMeters = routeLengthMeters(coords);
    const distMeters = meta?.distanceMeters ?? geomMeters;
    const km = distMeters / 1000;

    const baselineDistanceMeters =
      meta?.baselineDistanceMeters && meta.baselineDistanceMeters > 0
        ? meta.baselineDistanceMeters
        : distMeters;

    const detourRatio = baselineDistanceMeters > 0 ? distMeters / baselineDistanceMeters : 1;

    // Easy should strongly prefer believable/direct routes
    const easyDistancePenalty = km * 0.2;
    const easyDetourPenalty = detourRatio <= 1.08 ? 0 : (detourRatio - 1.08) * 140;

    // Hard can tolerate more wandering, but still not nonsense
    const hardDistanceBonus = km * 0.08;
    const hardDetourPenalty = detourRatio <= 1.14 ? 0 : (detourRatio - 1.14) * 70;

    return {
      coords,
      elevations,
      easyScore: scoreEasy(stats) + easyDistancePenalty + easyDetourPenalty,
      hardScore: scoreHard(stats) + hardDistanceBonus + hardDetourPenalty,
      distanceMeters: distMeters,
      durationSeconds: meta?.durationSeconds,
      segments,
      navSteps: attachTerrainHintsToNavSteps(meta?.navSteps ?? [], segments),
    } as Variant;
  }

  async function buildNearbyRoute(
    from: mapboxgl.LngLat,
    to: { lat: number; lng: number; name?: string },
    signal: AbortSignal
  ) {
    const map = mapRef.current;
    if (!map) {
      throw new Error("Map not ready");
    }

    const data = await fetchDirectionsRoute({
      from,
      to: new mapboxgl.LngLat(to.lng, to.lat),
      signal,
    });

    const first = getRoutesArray(data).find((route) => getRouteCoords(route));
    const navSteps = first ? buildNavSteps(first) : [];
    const raw = first?.geometry?.coordinates as [number, number][] | undefined;

    if (!first || !raw?.length) {
      throw new Error("No route found for nearby candidate");
    }

    const coords = getRouteCoords(first);
    if (!coords) throw new Error("Nearby candidate contains an unnecessary out-and-back");
    const geomMeters = routeLengthMeters(coords);
    const distMeters = typeof first?.distance === "number" ? first.distance : geomMeters;

    const variant = await buildVariant(map, coords, {
      distanceMeters: distMeters,
      durationSeconds: typeof first?.duration === "number" ? first.duration : undefined,
      baselineDistanceMeters: distMeters,
      navSteps,
    });

    return {
      coords: variant.coords,
      elevations: variant.elevations,
      distanceMeters: variant.distanceMeters,
      durationSeconds: variant.durationSeconds,
      segments: variant.segments,
      navSteps: variant.navSteps,
      score: variant.easyScore,
      to: {
        lat: to.lat,
        lng: to.lng,
        name: to.name,
      },
    };
  }

  function fitMapToRoute(
    map: mapboxgl.Map,
    coords: [number, number][],
    opts?: { variant?: VariantKey; flatten?: boolean }
  ) {
    if (!coords?.length) return;

    const bounds = new mapboxgl.LngLatBounds();

    coords.forEach(([lng, lat]) => bounds.extend([lng, lat]));

    const from = fromMarkerRef.current?.getLngLat();
    const to = destMarkerRef.current?.getLngLat();

    if (from) bounds.extend(from);
    if (to) bounds.extend(to);

    const isMobile = typeof window !== "undefined" && window.innerWidth < 768;

    followCameraPausedUntilRef.current = Date.now() + 1500;

    map.fitBounds(bounds, {
      padding: isMobile ? MOBILE_ROUTE_PADDING : DESKTOP_ROUTE_PADDING,
      duration: 700,
      curve: 1.4,
      essential: true,
      maxZoom: opts?.variant === "hard" ? 16 : 15,
      // Leaving the tilted, heading-up navigation camera for a flat, north-up overview
      ...(opts?.flatten ? { bearing: 0, pitch: 0 } : {}),
    });
  }

  function emitRouteReady(
    variantKey: VariantKey,
    variant: Variant,
    from: mapboxgl.LngLat,
    to: mapboxgl.LngLat,
    names?: {
      fromName?: string;
      toName?: string;
    }
  ) {
    onRouteReady?.({
      from: {
        lat: from.lat,
        lng: from.lng,
        name: names?.fromName ?? fromLocation?.name ?? "Start",
      },
      to: {
        lat: to.lat,
        lng: to.lng,
        name: names?.toName ?? destination?.name ?? "Destination",
      },
      difficulty: variantKey,
      coords: variant.coords,
      elevations: variant.elevations,
      segments: variant.segments,
      distanceMeters: variant.distanceMeters,
      durationSeconds: variant.durationSeconds,
      navSteps: variant.navSteps ?? [],
      // reset step index when a new route is emitted
      // (not part of payload, just reset here)
    });
  }

  function drawVariantLayers(map: mapboxgl.Map, variant: Variant) {
    const nextMode = map.getZoom() < DETAIL_ROUTE_ZOOM_THRESHOLD ? "overview" : "detail";

    clearOverviewRoute(map);
    clearRouteLayers(map);
    sweepRef.current.clear(map);

    if (nextMode === "overview") {
      drawOverviewRoute(map, variant.coords);
    } else if (variant.segments?.length) {
      drawSegments(map, variant.segments, sweepRef.current, () => mapRef.current);
    } else {
      const computed = classifySegments(variant.elevations, variant.coords);
      drawSegments(map, computed, sweepRef.current, () => mapRef.current);
    }

    renderedRouteModeRef.current = nextMode;
  }

  function renderVariantForZoom(map: mapboxgl.Map, variant: Variant, onSettled?: () => void) {
    drawVariantLayers(map, variant);

    // Two rAFs let the browser finish painting the new route layers before
    // fitBounds runs, so the padding calculation sees the final layout.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        fitMapToRoute(map, variant.coords, {
          variant: selectedVariantRef.current ?? "easy",
        });
        if (onSettled) {
          if (map.isMoving()) map.once("moveend", onSettled);
          else onSettled();
        }
      });
    });
  }

  function loadSavedRoute(map: mapboxgl.Map, savedRoute: SavedRouteRecord) {
    // Do not attempt to draw while the Mapbox style is still loading.
    // The restoration effect retries when terrain and style updates finish.
    if (!map.isStyleLoaded()) return;

    if (hasRedundantDetour(savedRoute.coords) || !savedRoute.navSteps?.length) {
      // Saved and restored records bypass the candidate filter. Regenerate
      // using the real endpoints instead of drawing their redundant journey.
      onSavedRouteNeedsRegeneration?.(hasRedundantDetour(savedRoute.coords) ? "redundant-detour" : "missing-navigation");
      const from = new mapboxgl.LngLat(savedRoute.from.lng, savedRoute.from.lat);
      const to = new mapboxgl.LngLat(savedRoute.to.lng, savedRoute.to.lat);
      ensureFromMarker(map, from);
      ensureDestMarker(map, to);
      selectedVariantRef.current = savedRoute.difficulty;
      void generateAlternativesBetweenPoints(map, from, to);
      return;
    }

    abortRef.current?.abort();
    routeReqIdRef.current += 1;
    const loadRequestId = routeReqIdRef.current;
    setRouteBusy(true);

    clearOverviewRoute(map);
    clearRouteLayers(map);
    sweepRef.current.clear(map);

    const from = new mapboxgl.LngLat(savedRoute.from.lng, savedRoute.from.lat);
    const to = new mapboxgl.LngLat(savedRoute.to.lng, savedRoute.to.lat);

    ensureFromMarker(map, from);
    ensureDestMarker(map, to);

    const coords = savedRoute.coords;
    if (!coords.length) {
      setRouteBusy(false);
      return;
    }

    const variant: Variant = {
      coords,
      elevations: savedRoute.elevations ?? [],
      easyScore: 0,
      hardScore: 0,
      distanceMeters: savedRoute.distanceMeters,
      durationSeconds: savedRoute.durationSeconds,
      segments: savedRoute.segments,
      navSteps: savedRoute.navSteps ?? [],
    };

    selectedVariantRef.current = savedRoute.difficulty;
    variantsRef.current = {
      easy: variant,
      hard: variant,
    };
    lastGoodDestRef.current = to;

    drawOverviewRoute(map, variant.coords);

    renderedRouteModeRef.current = "overview";

    syncDestinationMarkerToActiveRouteEndpoint(map, variant);

    emitRouteReady(savedRoute.difficulty, variant, from, to, {
      fromName: savedRoute.from.name,
      toName: savedRoute.to.name,
    });

    onVariantSelected?.(savedRoute.difficulty);

    onRouteDrawn?.();

    requestAnimationFrame(() => {
      const latestMap = mapRef.current;

      if (!latestMap) return;

      renderVariantForZoom(latestMap, variant, () => {
        if (loadRequestId === routeReqIdRef.current && mapRef.current === latestMap) {
          onSavedRouteLoaded?.(savedRoute._id);
        }
      });
      syncDestinationMarkerToActiveRouteEndpoint(latestMap, variant);
      requestAnimationFrame(() => {
        onVariantsReady?.();

        onRoutePrepared?.();
      });
    });
  }

  async function drawRouteBetweenPoints(
    map: mapboxgl.Map,
    from: mapboxgl.LngLat,
    to: mapboxgl.LngLat
  ) {
    if (!map.isStyleLoaded()) {
      await new Promise<void>((resolve) => map.once("load", () => resolve()));
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const reqId = ++routeReqIdRef.current;
    setRouteBusy(true, reqId);

    const drawSegmented = async (
      coords: [number, number][],

      navSteps: ReturnType<typeof buildNavSteps> = []
    ) => {
      if (hasRedundantDetour(coords)) {
        throw new Error("Route contains a redundant out-and-back detour");
      }
      drawOverviewRoute(map, coords);

      renderedRouteModeRef.current = "overview";

      syncDestinationMarkerToActiveRouteEndpoint(map, {
        coords,
        elevations: [],
        easyScore: 0,
        hardScore: 0,
        navSteps,
      });

      const getElevation = getElevationRef.current;
      const elevations = await Promise.all(
        coords.map(([lng, lat]) =>
          getElevation ? getElevation(map, lng, lat) : Promise.resolve(0)
        )
      );

      const segments = classifySegments(elevations, coords);

      const stats = computeRouteStats(elevations);

      const variant: Variant = {
        coords,
        elevations,
        easyScore: scoreEasy(stats),
        hardScore: scoreHard(stats),
        distanceMeters: routeLengthMeters(coords),
        segments,
        navSteps,
      };

      const variantKey = selectedVariantRef.current ?? "easy";

      selectedVariantRef.current = variantKey;

      variantsRef.current = {
        easy: variant,
        hard: variant,
      };

      emitRouteReady(variantKey, variant, from, to);
      onRouteDrawn?.();

      requestAnimationFrame(() => {
        if (reqId !== routeReqIdRef.current) return;

        const latestMap = mapRef.current;
        if (!latestMap) return;
        renderVariantForZoom(latestMap, variant);
        syncDestinationMarkerToActiveRouteEndpoint(latestMap, variant);
        requestAnimationFrame(() => {
          if (reqId !== routeReqIdRef.current) return;

          onVariantsReady?.();
          onRoutePrepared?.();
        });
      });
    };

    try {
      const url =
        `https://api.mapbox.com/directions/v5/mapbox/walking/` +
        `${from.lng},${from.lat};${to.lng},${to.lat}` +
        `?alternatives=true&geometries=geojson&overview=full&steps=true&exclude=ferry&access_token=${mapboxgl.accessToken}`;

      const res = await fetch(url, { signal: controller.signal });
      const data = await res.json();

      const firstRoute = getRoutesArray(data).find((route) => getRouteCoords(route));
      const navSteps = firstRoute ? buildNavSteps(firstRoute) : [];

      if (reqId !== routeReqIdRef.current) return;

      if (!firstRoute) {
        const fallback = lastGoodDestRef.current;
        if (fallback && destMarkerRef.current) {
          destMarkerRef.current.setLngLat(fallback);
          void notifyDestinationPicked(fallback);
        }
        onRouteFailed?.("We couldn’t generate a route for that selection.");
        return;
      }

      const coords = getRouteCoords(firstRoute);
      if (!coords) return;

      lastGoodDestRef.current = new mapboxgl.LngLat(to.lng, to.lat);

      await drawSegmented(coords, navSteps);
    } catch (err: any) {
      if (err?.name === "AbortError") return;

      const fallback = lastGoodDestRef.current;
      if (fallback && destMarkerRef.current) {
        destMarkerRef.current.setLngLat(fallback);
        void notifyDestinationPicked(fallback);
      }
      onRouteFailed?.("Something went wrong generating the route.");
    } finally {
      setRouteBusy(false, reqId);
    }
  }

  async function buildCandidateFromRoute(params: {
    map: mapboxgl.Map;

    route: DirectionsApiRoute;

    baselineDistanceMeters?: number;
  }) {
    const { map, route, baselineDistanceMeters } = params;

    const coords = getRouteCoords(route);

    if (!coords) return null;

    return buildVariant(map, coords, {
      distanceMeters: typeof route.distance === "number" ? route.distance : undefined,
      durationSeconds: getRouteDurationSeconds(route),
      baselineDistanceMeters,
      navSteps: buildNavSteps(route as any),
    });
  }

  async function collectBaseCandidates(params: {
    map: mapboxgl.Map;
    from: mapboxgl.LngLat;
    to: mapboxgl.LngLat;
    routes: DirectionsApiRoute[];
    baselineMeters: number;
    candidates: Variant[];
  }) {
    const { map, from, to, routes, candidates } = params;
    let { baselineMeters } = params;

    for (const route of routes.slice(0, 4)) {
      const coords = getRouteCoords(route);
      if (!coords) continue;

      const distMeters = getRouteDistanceMeters(route, coords);

      if (!Number.isFinite(baselineMeters) || baselineMeters === Infinity) {
        baselineMeters = distMeters;
      }

      if (
        isSillyRoute({
          from,
          to,
          routeMeters: distMeters,
          baselineMeters,
          maxDetourRatio: 1.12,
          maxLoopiness: 1.8,
        })
      ) {
        continue;
      }

      if (hasDuplicateCandidate(candidates, coords)) continue;

      const candidate = await buildCandidateFromRoute({
        map,
        route,
        baselineDistanceMeters: baselineMeters,
      });

      if (candidate) {
        candidates.push(candidate);
      }
    }

    return baselineMeters;
  }

  async function collectDetourCandidates(params: {
    map: mapboxgl.Map;
    from: mapboxgl.LngLat;
    to: mapboxgl.LngLat;
    waypoints: mapboxgl.LngLat[];
    controller: AbortController;
    reqId: number;
    candidates: Variant[];
    baselineMeters: number;
  }) {
    const { map, from, to, waypoints, controller, reqId, candidates, baselineMeters } = params;

    for (const waypoint of waypoints) {
      if (reqId !== routeReqIdRef.current) return;

      const detourData = await fetchDirectionsRoute({
        from,
        to,
        via: waypoint,
        signal: controller.signal,
      });

      const detourRoutes = getRoutesArray(detourData);
      if (!detourRoutes.length) continue;

      for (const detourRoute of detourRoutes.slice(0, 2)) {
        // Artificial waypoints must not manufacture narrow loops or parallel
        // out-and-backs.
        const coords = getRouteCoords(detourRoute);
        if (!coords) continue;

        const distMeters = getRouteDistanceMeters(detourRoute, coords);

        if (
          isSillyRoute({
            from,
            to,
            routeMeters: distMeters,
            baselineMeters,
            maxDetourRatio: 1.5,
            maxLoopiness: 2.35,
          })
        ) {
          continue;
        }

        if (hasDuplicateCandidate(candidates, coords)) continue;

        const candidate = await buildVariant(map, coords, {
          distanceMeters: distMeters,
          durationSeconds: getRouteDurationSeconds(detourRoute),
          baselineDistanceMeters: baselineMeters,
          navSteps: buildNavSteps(detourRoute as any),
        });

        candidates.push(candidate);

        if (candidates.length >= 6) return;
      }
    }
  }

  async function addFallbackCandidate(params: {
    map: mapboxgl.Map;
    routes: DirectionsApiRoute[];
    candidates: Variant[];
    baselineMeters: number;
  }) {
    const { map, routes, candidates, baselineMeters } = params;

    if (candidates.length > 0) return;

    const firstRoute = routes[0];
    if (!firstRoute) return;

    const fallbackCandidate = await buildCandidateFromRoute({
      map,
      route: firstRoute,
      baselineDistanceMeters: baselineMeters,
    });

    if (fallbackCandidate) {
      candidates.push(fallbackCandidate);
    }
  }

  async function generateAlternativesBetweenPoints(
    map: mapboxgl.Map,
    from: mapboxgl.LngLat,
    to: mapboxgl.LngLat,
    opts?: { randomize?: boolean }
  ) {
    if (!map.isStyleLoaded()) {
      await new Promise<void>((resolve) => map.once("load", () => resolve()));
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const reqId = ++routeReqIdRef.current;
    setRouteBusy(true, reqId);

    variantsRef.current = null;
    selectedVariantRef.current = null;
    clearOverviewRoute(map);
    clearRouteLayers(map);
    sweepRef.current.clear(map);
    renderedRouteModeRef.current = null;

    // Give up on a stuck generation instead of spinning forever. Not every step honors the
    // abort signal, so also retire this reqId: the reqId checks below then drop late results.
    const routeTimeoutId = setTimeout(() => {
      if (reqId !== routeReqIdRef.current) return;
      routeReqIdRef.current += 1;
      controller.abort();
      setRouteBusy(false, reqId);
      onRouteFailed?.("Route is taking too long to generate. Try a different destination.");
    }, 25_000);

    try {
      const baseData = await fetchDirectionsRoute({ from, to, signal: controller.signal });
      if (reqId !== routeReqIdRef.current) return;

      const baseRoutes = getRoutesArray(baseData);

      let baselineMeters = findBaselineMeters(baseRoutes);
      const candidates: Variant[] = [];

      baselineMeters = await collectBaseCandidates({
        map,
        from,
        to,
        routes: baseRoutes,
        baselineMeters,
        candidates,
      });

      if (candidates.length < 2 || opts?.randomize) {
        await collectDetourCandidates({
          map,
          from,
          to,
          waypoints: detourWaypointRings(from, to, opts?.randomize),
          controller,
          reqId,
          candidates,
          baselineMeters,
        });
      }

      if (reqId !== routeReqIdRef.current) return;

      await addFallbackCandidate({
        map,
        routes: baseRoutes,
        candidates,
        baselineMeters,
      });

      if (reqId !== routeReqIdRef.current) return;

      if (candidates.length === 0) {
        onRouteFailed?.("We couldn’t generate a route for that selection.");
        return;
      }

      // When the user re-runs generation from the same origin, pass previously
      // shown route midpoints so pickEasyAndHardVariants skips near-duplicates
      // and surfaces a genuinely different path.
      const avoidFingerprints = opts?.randomize ? shownRouteFingerprintsRef.current : undefined;
      const { easy, hard } = pickEasyAndHardVariants(candidates, avoidFingerprints);

      const fp = (c: Variant) => {
        const mid = c.coords[Math.floor(c.coords.length / 2)];
        return `${mid[0].toFixed(4)},${mid[1].toFixed(4)}`;
      };
      shownRouteFingerprintsRef.current.add(fp(easy));
      shownRouteFingerprintsRef.current.add(fp(hard));


      variantsRef.current = {
        easy,
        hard,
      };

      const forcedVariantKey = selectedVariantRef.current ?? selectedVariant ?? "easy";

      selectedVariantRef.current = forcedVariantKey;

      const sameRoute = isNearDuplicateRoute(easy.coords, hard.coords);

      const initial = selectedVariant ?? "easy";
      selectedVariantRef.current = initial;

      const initialVariant = initial === "hard" ? hard : easy;

      if (sameRoute) {
        onVariantsCollapsed?.({
          selected: initial,

          message:
            initial === "hard"
              ? "Hard ended up matching Easy here. Try another destination for a more distinct hard route."
              : "Easy and Hard are effectively the same for this destination. Try another destination for more variety.",
        });
      }

      // Fast first paint

      drawOverviewRoute(map, initialVariant.coords);
      renderedRouteModeRef.current = "overview";
      syncDestinationMarkerToActiveRouteEndpoint(map, initialVariant);
      emitRouteReady(initial, initialVariant, from, to);
      onRouteDrawn?.();
      onVariantsReady?.();
      onRoutePrepared?.();

      // Upgrade to detailed render on the next frame

      requestAnimationFrame(() => {
        if (reqId !== routeReqIdRef.current) return;

        const latestMap = mapRef.current;

        if (!latestMap) return;

        renderVariantForZoom(latestMap, initialVariant);
        syncDestinationMarkerToActiveRouteEndpoint(latestMap, initialVariant);
      });

      // Upgrade to detailed render on the next frame
    } catch (err: any) {
      if (err?.name === "AbortError") return;
      console.error("generateAlternativesBetweenPoints error:", err);
      onRouteFailed?.("Something went wrong generating the route.");
    } finally {
      clearTimeout(routeTimeoutId);
      setRouteBusy(false, reqId);
    }
  }

  const controlsCssText = useMemo(() => {
    return `
      .hf-map .mapboxgl-ctrl-top-left {
        top: var(--hf-mapbox-top-left-offset, 84px);
        left: 7px;
      }

      .hf-map .mapboxgl-ctrl-group {
        border: 1px solid rgba(255,255,255,0.45);
        border-radius: 16px;
        overflow: hidden;
        box-shadow: 0 10px 24px rgba(0,0,0,0.14);
        background: rgba(255,255,255,0.62);
        backdrop-filter: blur(14px);
        -webkit-backdrop-filter: blur(14px);
      }

      .hf-map .mapboxgl-ctrl-group button {
        width: 42px;
        height: 42px;
      }

      .hf-map .mapboxgl-ctrl-group button + button { border-top: 1px solid rgba(0,0,0,0.06); }
      .hf-map .mapboxgl-ctrl-group button:hover { background: rgba(255,255,255,0.85); }
      .hf-map .mapboxgl-ctrl-group button:active { background: rgba(255,255,255,0.92); }

      .hf-map .mapboxgl-ctrl-icon { filter: saturate(0) brightness(0.15); }

      .hf-map .mapboxgl-ctrl-top-left { z-index: 6; }

      /* A long press opens the place menu, not iOS's text selection or callout */
      .hf-map { -webkit-touch-callout: none; -webkit-user-select: none; user-select: none; }

      .hf-map .hf-place-menu-popup { z-index: 10; }
      .hf-map .hf-place-menu-popup .mapboxgl-popup-tip { display: none; }
      .hf-map .hf-place-menu-popup .mapboxgl-popup-content {
        padding: 4px;
        border-radius: 14px;
        background: #ffffff;
        box-shadow: 0 10px 24px rgba(0,0,0,0.18);
      }
      .hf-place-menu { display: flex; flex-direction: column; min-width: 140px; }
      .hf-place-menu button {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 10px 12px;
        border-radius: 10px;
        font-size: 15px;
        font-weight: 600;
        color: #0f172a;
        text-align: left;
      }
      .hf-place-menu button:hover, .hf-place-menu button:active { background: rgba(22,163,74,0.1); }
      .hf-place-menu button span {
        width: 12px;
        height: 12px;
        border-radius: 9999px;
        box-shadow: 0 0 0 2px #ffffff, 0 1px 3px rgba(0,0,0,0.3);
      }
      .dark .hf-map .hf-place-menu-popup .mapboxgl-popup-content { background: #1e293b; }
      .dark .hf-place-menu button { color: #f1f5f9; }
    `;
  }, []);

  useEffect(() => {
    selectedVariantRef.current = selectedVariant ?? null;
  }, [selectedVariant]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !fromLocation) return;
    if (isNavigatingRef.current) return;

    const existing = fromMarkerRef.current?.getLngLat();
    if (
      existing &&
      Math.abs(existing.lng - fromLocation.lng) < 0.00005 &&
      Math.abs(existing.lat - fromLocation.lat) < 0.00005
    ) {
      return;
    }

    const ll = new mapboxgl.LngLat(fromLocation.lng, fromLocation.lat);
    ensureFromMarker(map, ll);

    // A start typed into Plan Your Route may be off screen; show it with the destination
    if (startPinnedRef.current && !variantsRef.current) {
      const to = destMarkerRef.current?.getLngLat();
      if (to) {
        fitMapToRoute(map, [
          [ll.lng, ll.lat],
          [to.lng, to.lat],
        ]);
      } else {
        map.flyTo({ center: ll, zoom: 15, essential: true });
      }
    }
  }, [fromLocation]);

  // Back to the current location: put the start on the rider unless a route is showing,
  // which keeps its start until the next route replaces it
  const wasStartPinnedRef = useRef(startPinned);
  useEffect(() => {
    const wasPinned = wasStartPinnedRef.current;
    wasStartPinnedRef.current = startPinned;
    if (!wasPinned || startPinned) return;

    const map = mapRef.current;
    if (!map || variantsRef.current || isNavigatingRef.current) return;
    restoreFromToCurrentLocation(map);
  }, [startPinned]);

  useEffect(() => {
    if (!mapContainerRef.current || mapRef.current) return;
    if (!process.env.NEXT_PUBLIC_MAPBOX_TOKEN && !mapboxgl.accessToken) return;

    const prevHtmlOverflow = document.documentElement.style.overflow;
    const prevBodyOverflow = document.body.style.overflow;
    const prevBodyHeight = document.body.style.height;
    const prevBodyOverscroll = (document.body.style as any).overscrollBehavior;
    let stopWatchingLocation: (() => void) | null = null;

    // Lock the page scroll so iOS rubber-band overscroll can't visually pull
    // the full-screen map away from the viewport edges.
    document.documentElement.style.overflow = "hidden";
    document.body.style.overflow = "hidden";
    document.body.style.height = "100%";
    (document.body.style as any).overscrollBehavior = "none";

    const controlsStyleEl = document.createElement("style");
    controlsStyleEl.setAttribute("data-hf-mapbox-controls", "true");
    controlsStyleEl.textContent = controlsCssText;
    document.head.appendChild(controlsStyleEl);

    const map = new mapboxgl.Map({
      container: mapContainerRef.current,
      style:
        theme === "dark"
          ? "mapbox://styles/mapbox/dark-v11"
          : "mapbox://styles/mapbox/outdoors-v12",
      center: [-73.761, 40.715],
      zoom: 13,
      clickTolerance: 8,
    });

    mapRef.current = map;

    const rerenderForZoom = () => {
      const v = variantsRef.current;
      if (!v) return;

      const nextMode = map.getZoom() < DETAIL_ROUTE_ZOOM_THRESHOLD ? "overview" : "detail";
      if (renderedRouteModeRef.current === nextMode) return;

      const active = (selectedVariantRef.current ?? "easy") === "hard" ? v.hard : v.easy;
      drawVariantLayers(map, active);
    };

    map.on("zoomend", rerenderForZoom);

    const resetRecenterOnManualMove = (
      event: mapboxgl.MapboxEvent & { originalEvent?: Event }
    ) => {
      // Recenter animations and automatic camera updates have no original input event.
      if (event.originalEvent) onManualMapMoveRef.current?.();
    };
    map.on("movestart", resetRecenterOnManualMove);

    const pauseFollowCamera = () => {
      followCameraPausedUntilRef.current = Date.now() + 10_000;
    };

    // Pause camera follow for 10 s after any manual gesture so the map doesn't
    // snap back to the user's position mid-interaction.
    map.on("dragstart", pauseFollowCamera);
    map.on("rotatestart", pauseFollowCamera);
    map.on("pitchstart", pauseFollowCamera);

    map.dragPan.enable();
    map.touchZoomRotate.enable();
    map.doubleClickZoom.enable();
    map.scrollZoom.enable();
    map.keyboard.enable();

    const containerEl = map.getContainer();
    const canvasContainerEl = map.getCanvasContainer();

    containerEl.style.touchAction = "none";
    canvasContainerEl.style.touchAction = "none";
    (containerEl.style as any).overscrollBehavior = "none";
    (canvasContainerEl.style as any).overscrollBehavior = "none";

    containerEl.style.setProperty(
      "--hf-mapbox-top-left-offset",
      `${TOP_LEFT_CONTROLS_OFFSET_PX}px`
    );

    try {
      const center = map.getCenter();
      ensureFromMarker(map, center);
      void notifyFromPicked(center, { immediateName: "Locating…" });
    } catch {}

    tileCacheRef.current.clear();
    getElevationRef.current = createTerrainElevationGetter({
      tileCache: tileCacheRef.current,
      demTileset: "mapbox.terrain-rgb",
      elevZoom: 14,
      getAccessToken: () =>
        process.env.NEXT_PUBLIC_MAPBOX_TOKEN ?? mapboxgl.accessToken ?? undefined,
    });

    function handlePickAt(lngLat: mapboxgl.LngLat) {
      if (!mapRef.current) return;

      const allowed = canAcceptDestination?.({
        lat: lngLat.lat,
        lng: lngLat.lng,
      });

      if (allowed === false) return;

      ensureDestMarker(mapRef.current, lngLat);
      void notifyDestinationPicked(lngLat);
    }

    // Long-pressing a spot (right-clicking with a mouse) asks whether the route starts or
    // ends there
    function openPlaceMenu(lngLat: mapboxgl.LngLat) {
      if (isNavigatingRef.current) return;
      closePlaceMenu();

      const menu = document.createElement("div");
      menu.className = "hf-place-menu";
      const addOption = (label: string, color: string, onPick: () => void) => {
        const button = document.createElement("button");
        button.type = "button";
        const dot = document.createElement("span");
        dot.style.background = color;
        button.append(dot, label);
        button.addEventListener("click", () => {
          closePlaceMenu();
          onPick();
        });
        menu.appendChild(button);
      };
      addOption("Start here", "#16a34a", () => void notifyStartPicked(lngLat));
      addOption("Go here", "#2563eb", () => handlePickAt(lngLat));

      placeMenuRef.current = new mapboxgl.Popup({
        closeButton: false,
        closeOnClick: false,
        offset: 14,
        className: "hf-place-menu-popup",
      })
        .setLngLat(lngLat)
        .setDOMContent(menu)
        .addTo(map);
    }

    let pressTimer: number | null = null;
    let pressPoint: mapboxgl.Point | null = null;
    // The finger lifting after a long press must not also count as a tap
    let ignoreClicksUntil = 0;

    const cancelPress = () => {
      if (pressTimer !== null) window.clearTimeout(pressTimer);
      pressTimer = null;
    };

    map.on("touchstart", (e) => {
      cancelPress();
      if (e.originalEvent.touches.length !== 1) return;
      pressPoint = e.point;
      const lngLat = e.lngLat;
      pressTimer = window.setTimeout(() => {
        pressTimer = null;
        ignoreClicksUntil = Date.now() + 600;
        openPlaceMenu(lngLat);
      }, LONG_PRESS_MS);
    });
    map.on("touchmove", (e) => {
      if (pressPoint && e.point.dist(pressPoint) > LONG_PRESS_SLOP_PX) cancelPress();
    });
    map.on("touchend", cancelPress);
    map.on("touchcancel", cancelPress);
    map.on("contextmenu", (e) => {
      e.preventDefault();
      openPlaceMenu(e.lngLat);
    });

    let lastTapAt = 0;
    map.on("click", (e) => {
      const now = Date.now();
      if (now < ignoreClicksUntil) return;
      // A tap away from the open menu just closes it
      if (placeMenuRef.current) return closePlaceMenu();
      if (now - lastTapAt < 320) return;
      lastTapAt = now;
      if (!e?.lngLat) return;
      handlePickAt(e.lngLat);
    });

    map.on("load", () => {
      try {
        map.addSource("mapbox-dem", {
          type: "raster-dem",
          url: "mapbox://mapbox.terrain-rgb",
          tileSize: 512,
          maxzoom: 14,
        });
        map.setTerrain({ source: "mapbox-dem", exaggeration: 1 });
      } catch {}

      getLocationOnce(
        (pos) => {
          const { latitude, longitude } = pos.coords;

          const ll = new mapboxgl.LngLat(longitude, latitude);

          latestDeviceLocationRef.current = ll;

          previousDeviceLocationRef.current = ll;
          reportLocationAccuracy(pos.coords.accuracy);

          if (isNavigatingRef.current) {
            // Use puck immediately instead of showing raw GPS marker
            const puck = ensureNavigationPuck(map, ll);
            puck.getElement().style.removeProperty("display");
          } else if (!variantsRef.current && !savedRouteToLoadRef.current && !startPinnedRef.current) {
            ensureFromMarker(map, ll);
            void notifyFromPicked(ll, { immediateName: "Current location" });
          }

          if (!variantsRef.current && !savedRouteToLoadRef.current && !startPinnedRef.current) {
            // A rough guess shows the area around it rather than a street that's likely wrong
            const zoom = locationApproximateRef.current ? 12 : 15;
            map.flyTo({ center: [longitude, latitude], zoom, essential: true });
          }
          syncStartAndYou(map);
        },
        () => {}
      );

      stopWatchingLocation = watchLocation(
        (pos) => {
          const { latitude, longitude, heading, speed } = pos.coords;

          const ll = new mapboxgl.LngLat(longitude, latitude);

          latestDeviceLocationRef.current = ll;
          const wasApproximate = locationApproximateRef.current;
          reportLocationAccuracy(pos.coords.accuracy);

          let puckLngLat = ll;
          let snappedRouteBearing: number | null = null;

          const activeRouteCoords = getActiveVariantCoords();

          if (isNavigatingRef.current && headingToStartRef.current && activeRouteCoords?.length) {
            const metersToStart = ll.distanceTo(new mapboxgl.LngLat(...activeRouteCoords[0]));
            if (metersToStart <= REACHED_START_METERS) {
              headingToStartRef.current = false;
              clearRejoin(map);
              onHeadToStartChangeRef.current?.(null);
            } else {
              onHeadToStartChangeRef.current?.(metersToStart);
            }
          }

          if (isNavigatingRef.current && activeRouteCoords?.length) {
            const snapped = snapPointToRoute(ll, activeRouteCoords);

            if (snapped.distanceMeters <= 20) {
              puckLngLat = snapped.point;
              snappedRouteBearing = snapped.bearing;
            }

            if (snapped.distanceMeters <= BACK_ON_ROUTE_METERS) {
              lastOnRouteSegmentIndexRef.current = snapped.segmentIndex;
            }

            // Not on the route yet, so not off it either
            const prevOffRoute = offRouteStateRef.current;
            const nextOffRoute = headingToStartRef.current ? prevOffRoute : nextOffRouteState(prevOffRoute, {
              distanceMeters: snapped.distanceMeters,
              accuracyMeters: pos.coords.accuracy,
              now: Date.now(),
            });
            offRouteStateRef.current = nextOffRoute;
            if (nextOffRoute.isOffRoute !== prevOffRoute.isOffRoute) {
              if (!nextOffRoute.isOffRoute) clearRejoin(map);
              onOffRouteChangeRef.current?.(nextOffRoute.isOffRoute);
            }
          }

          const effectiveHeading = resolveHeading({
            reportedHeading:
              typeof heading === "number" && Number.isFinite(heading) ? heading : null,

            previous: previousDeviceLocationRef.current,

            current: ll,

            lastResolvedHeading: lastResolvedHeadingRef.current,

            speedMps: typeof speed === "number" && Number.isFinite(speed) ? speed : null,
          });

          if (isNavigatingRef.current) {
            const puck = ensureNavigationPuck(map, puckLngLat);
            puck.getElement().style.removeProperty("display");

            const puckEl = puck.getElement() as HTMLDivElement & {
              __setRotation?: (deg: number) => void;
            };

            const targetHeading =
              typeof snappedRouteBearing === "number" && Number.isFinite(snappedRouteBearing)
                ? snappedRouteBearing
                : typeof effectiveHeading === "number" && Number.isFinite(effectiveHeading)
                  ? effectiveHeading
                  : null;

            if (typeof targetHeading === "number" && Number.isFinite(targetHeading)) {
              const prev = smoothedHeadingRef.current ?? targetHeading;

              // Exponential moving average to smooth out GPS heading jitter.
              // Alpha of 0.2 means each new reading contributes 20% weight,
              // keeping the puck arrow stable while still tracking turns.
              const alpha = 0.2;
              const smoothed = prev + (targetHeading - prev) * alpha;

              smoothedHeadingRef.current = smoothed;

              const relativeHeading = smoothed - map.getBearing();

              puckEl.__setRotation?.(relativeHeading);
            }

            fromMarkerRef.current?.getElement().style.removeProperty("display");
            fromMarkerRef.current?.getElement().style.removeProperty("opacity");
            fromMarkerRef.current?.setDraggable(false);
          } else {
            // GPS updates only move the green marker when no route is present.
            // Otherwise it remains the fixed start, even when guidance is paused.
            if (!variantsRef.current && !savedRouteToLoadRef.current && !startPinnedRef.current) {
              const previousStart = fromMarkerRef.current?.getLngLat();
              ensureFromMarker(map, ll);

              // The first reading is often the roughest. Let a better one become the start,
              // not just move the marker, and bring it into view if the first was a guess
              if (!previousStart || previousStart.distanceTo(ll) > START_REFRESH_METERS) {
                void notifyFromPicked(ll, { immediateName: "Current location" });
              }
              if (wasApproximate && !locationApproximateRef.current) {
                map.flyTo({ center: ll, zoom: 15, essential: true });
              }
            }
            fromMarkerRef.current?.getElement().style.removeProperty("display");

            // Hide puck when not navigating
            navigationPuckRef.current?.getElement().style.setProperty("display", "none");
          }

          if (isNavigatingRef.current) {
            onNavigationLocationChange?.({ lat: latitude, lng: longitude });
          }

          if (isNavigatingRef.current && Date.now() >= followCameraPausedUntilRef.current) {
            const nextBearing =
              typeof smoothedHeadingRef.current === "number" &&
              Number.isFinite(smoothedHeadingRef.current)
                ? smoothedHeadingRef.current
                : typeof snappedRouteBearing === "number" && Number.isFinite(snappedRouteBearing)
                  ? snappedRouteBearing
                  : typeof effectiveHeading === "number" && Number.isFinite(effectiveHeading)
                    ? effectiveHeading
                    : map.getBearing();

            if (!map.isMoving()) {
              map.easeTo({
                center: [puckLngLat.lng, puckLngLat.lat],
                zoom: Math.max(map.getZoom(), 15),
                bearing: nextBearing,
                pitch: speed && speed > 0.8 ? 45 : map.getPitch(),
                duration: 600,
                essential: true,
              });
            }
          }
          const persistedHeading =
            typeof smoothedHeadingRef.current === "number" &&
            Number.isFinite(smoothedHeadingRef.current)
              ? smoothedHeadingRef.current
              : typeof snappedRouteBearing === "number" && Number.isFinite(snappedRouteBearing)
                ? snappedRouteBearing
                : typeof effectiveHeading === "number" && Number.isFinite(effectiveHeading)
                  ? effectiveHeading
                  : null;

          if (typeof persistedHeading === "number" && Number.isFinite(persistedHeading)) {
            lastResolvedHeadingRef.current = persistedHeading;
          }

          previousDeviceLocationRef.current = ll;
          syncStartAndYou(map);
        },
        () => {}
      );


    });

    return () => {
      try {
        const injected = document.querySelector('style[data-hf-mapbox-controls="true"]');
        injected?.parentElement?.removeChild(injected);
      } catch {}

      try {
        fromMarkerRef.current?.remove();
      } catch {}
      try {
        destMarkerRef.current?.remove();
      } catch {}
      fromMarkerRef.current = null;
      destMarkerRef.current = null;
      youMarkerRef.current?.remove();
      youMarkerRef.current = null;
      startLabelRef.current = null;

      try {
        sweepRef.current.destroy(map);
      } catch {}

      try {
        clearOverviewRoute(map);
        clearRouteLayers(map);
      } catch {}

      try {
        map.off("dragstart", pauseFollowCamera);
        map.off("movestart", resetRecenterOnManualMove);
        map.off("rotatestart", pauseFollowCamera);
        map.off("pitchstart", pauseFollowCamera);
      } catch {}

      try {
        map.remove();
      } catch {}
      mapRef.current = null;

      stopWatchingLocation?.();

      document.documentElement.style.overflow = prevHtmlOverflow;
      document.body.style.overflow = prevBodyOverflow;
      document.body.style.height = prevBodyHeight;
      (document.body.style as any).overscrollBehavior = prevBodyOverscroll;

      abortRef.current?.abort();
      setRouteBusy(false);

      try {
        navigationPuckRef.current?.remove();
      } catch {}
      navigationPuckRef.current = null;
    };
  }, [controlsCssText]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (!destination) {
      if (variantsRef.current) return;

      try {
        destMarkerRef.current?.remove();
      } catch {}
      destMarkerRef.current = null;

      lastGoodDestRef.current = null;
      clearOverviewRoute(map);
      clearRouteLayers(map);
      sweepRef.current.clear(map);
      renderedRouteModeRef.current = null;

      return;
    }

    const existing = destMarkerRef.current?.getLngLat();

    const changed =
      !existing ||
      Math.abs(existing.lng - destination.lng) > 0.00005 ||
      Math.abs(existing.lat - destination.lat) > 0.00005;

    if (changed) {
      const routeIsAlreadyPrepared = !!variantsRef.current;

      const generatedRouteRecentlyRan = !!routeAlternativesNonce && routeAlternativesNonce > 0;

      const isGeneratedRouteInFlight = generatedRouteRecentlyRan && !!busyReqIdRef.current;

      if (routeIsAlreadyPrepared || isGeneratedRouteInFlight) {
        // preserve generated route while syncing destination marker
      } else {
        invalidateRouteNow();
      }
    }

    if (changed) {
      ensureDestMarker(map, [destination.lng, destination.lat]);
    } else if (variantsRef.current) {
      syncDestinationMarkerToActiveRouteEndpoint(map);
    } else {
      ensureDestMarker(map, [destination.lng, destination.lat]);
    }

    if (changed && !routeActive && !busyReqIdRef.current) {
      const from = fromMarkerRef.current?.getLngLat();

      if (from) {
        fitMapToRoute(map, [
          [from.lng, from.lat],
          [destination.lng, destination.lat],
        ]);
      } else {
        map.flyTo({ center: [destination.lng, destination.lat], zoom: 15, essential: true });
      }
    }
  }, [destination]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (!routeRequestNonce) return;

    const from = fromMarkerRef.current?.getLngLat();
    const to = destMarkerRef.current?.getLngLat();
    if (!from || !to) return;

    void drawRouteBetweenPoints(map, from, to);
  }, [routeRequestNonce]);

  useEffect(() => {
    const map = mapRef.current;
    if (clearRouteNonce == null) return;
    if (!map) return;

    abortRef.current?.abort();
    routeReqIdRef.current += 1;

    clearOverviewRoute(map);
    clearRouteLayers(map);
    clearRejoin(map);
    sweepRef.current.clear(map);

    lastGoodDestRef.current = null;
    variantsRef.current = null;
    selectedVariantRef.current = null;
    renderedRouteModeRef.current = null;
    setRouteBusy(false);
    restoreFromToCurrentLocation(map);
  }, [clearRouteNonce]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (clearDestinationNonce == null) return;

    abortRef.current?.abort();
    routeReqIdRef.current += 1;

    try {
      destMarkerRef.current?.remove();
    } catch {}
    destMarkerRef.current = null;

    clearOverviewRoute(map);
    clearRouteLayers(map);
    sweepRef.current.clear(map);
    lastGoodDestRef.current = null;
    variantsRef.current = null;
    selectedVariantRef.current = null;
    renderedRouteModeRef.current = null;
    setRouteBusy(false);
    restoreFromToCurrentLocation(map);
  }, [clearDestinationNonce]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (!recenterNonce) return;

    const recenterAt = (ll: mapboxgl.LngLat) => {
      if (
        !isNavigatingRef.current &&
        !variantsRef.current &&
        !savedRouteToLoadRef.current &&
        !startPinnedRef.current
      ) {
        const existing = fromMarkerRef.current?.getLngLat();

        if (
          !existing ||
          Math.abs(existing.lng - ll.lng) > 0.00005 ||
          Math.abs(existing.lat - ll.lat) > 0.00005
        ) {
          ensureFromMarker(map, ll);
        }
        void notifyFromPicked(ll, { immediateName: "Current location" });
      }

      followCameraPausedUntilRef.current = 0;
      map.easeTo({
        center: [ll.lng, ll.lat],
        zoom: Math.max(map.getZoom(), 14),
        duration: 550,
        essential: true,
      });
    };

    // The location watcher already updates this point. Reuse it immediately
    // instead of waiting for a new high-accuracy GPS fix on every press.
    const latestLocation = latestDeviceLocationRef.current;
    if (latestLocation) {
      recenterAt(latestLocation);
      return;
    }

    return getLocationOnce(
      (pos) => {
        const { latitude, longitude } = pos.coords;
        const ll = new mapboxgl.LngLat(longitude, latitude);
        latestDeviceLocationRef.current = ll;
        recenterAt(ll);
      },
      () => {
        const markerLL = fromMarkerRef.current?.getLngLat();
        const lng = fromLocation?.lng ?? markerLL?.lng;
        const lat = fromLocation?.lat ?? markerLL?.lat;

        if (lng == null || lat == null) return;

        map.easeTo({
          center: [lng, lat],
          zoom: Math.max(map.getZoom(), 14),
          duration: 550,
          essential: true,
        });
      }
    );
  }, [recenterNonce]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (!routeAlternativesNonce) return;

    const from = fromMarkerRef.current?.getLngLat();
    const to = destMarkerRef.current?.getLngLat();
    if (!from || !to) return;

    // A rerun (same start and destination) asks for something different; a new start, such as
    // a new route from where the rider is now, should get the best route instead
    const fromToKey = `${from.lng.toFixed(4)},${from.lat.toFixed(4)}>${to.lng.toFixed(5)},${to.lat.toFixed(5)}`;
    const isRerun = lastAlternativesFromToRef.current === fromToKey;
    lastAlternativesFromToRef.current = fromToKey;
    if (!isRerun) shownRouteFingerprintsRef.current = new Set();

    void generateAlternativesBetweenPoints(map, from, to, { randomize: isRerun });
  }, [routeAlternativesNonce]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !rejoinRouteNonce) return;
    if (!isNavigatingRef.current) return;

    const here = latestDeviceLocationRef.current;
    const coords = getActiveVariantCoords();
    if (!here || !coords?.length) return;

    const target = findRejoinPoint(here, coords, lastOnRouteSegmentIndexRef.current);
    if (!target) return;

    showWayToRoute(map, here, target, () =>
      toast.error("Couldn't find a way back to the route. Try a new route from here.")
    );
  }, [rejoinRouteNonce]);

  // Ending a ride returns from the follow camera to the whole route
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !routeOverviewNonce) return;

    const coords = getActiveVariantCoords();
    if (!coords?.length) return;

    fitMapToRoute(map, coords, { variant: selectedVariantRef.current ?? "easy", flatten: true });
  }, [routeOverviewNonce]);

  useEffect(() => {
    if (typeof findDownhillNonce !== "number" || findDownhillNonce <= 0) return;

    const nonce = findDownhillNonce;
    async function waitForFindDownhillReady() {
      for (let attempt = 0; attempt < 16; attempt += 1) {
        const map = mapRef.current;
        const latestDeviceLocation = latestDeviceLocationRef.current;

        const getElevation = getElevationRef.current;

        if (map && latestDeviceLocation && getElevation) {
          return { map, origin: latestDeviceLocation };
        }

        await new Promise((resolve) => window.setTimeout(resolve, 150));
      }

      return null;
    }

    async function run() {
      const ready = await waitForFindDownhillReady();

      if (!ready) {
        onRouteFailed?.("Still finding your location and terrain. Try again in a second.");
        setRouteBusy(false);
        return;
      }

      if (lastHandledDownhillNonceRef.current === nonce) return;
      lastHandledDownhillNonceRef.current = nonce;

      const { map, origin } = ready;

      ensureFromMarker(map, origin);

      latestDeviceLocationRef.current = origin;

      void notifyFromPicked(origin, { immediateName: "Current location" });

      if (!map.isStyleLoaded()) {
        await new Promise<void>((resolve) => map.once("load", () => resolve()));
      }

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      const reqId = ++routeReqIdRef.current;
      setRouteBusy(true, reqId);

      const originKey = `${origin.lat.toFixed(4)},${origin.lng.toFixed(4)}`;
      const isDownhillRerun = lastDownhillOriginKeyRef.current === originKey;
      lastDownhillOriginKeyRef.current = originKey;
      if (!isDownhillRerun) recentDownhillCoordsRef.current = [];

      try {
        const { route: routeResult, limitedOptions } = await findDownhillNearby(
          { lat: origin.lat, lng: origin.lng },
          async (
            start: { lat: number; lng: number },
            end: { lat: number; lng: number },
            signal: AbortSignal
          ) => {
            return buildNearbyRoute(new mapboxgl.LngLat(start.lng, start.lat), end, signal);
          },
          controller.signal,
          {
            recentRouteCoords: recentDownhillCoordsRef.current,
            angleOffset: Math.random() * (2 * Math.PI),
          }
        );

        if (reqId !== routeReqIdRef.current) return;

        // Remember this route so future presses can avoid near-duplicates (cap at 3)
        recentDownhillCoordsRef.current = [
          routeResult.coords,
          ...recentDownhillCoordsRef.current,
        ].slice(0, 3);

        const to = new mapboxgl.LngLat(routeResult.to.lng, routeResult.to.lat);

        ensureDestMarker(map, to);
        lastGoodDestRef.current = to;

        const variant: Variant = {
          coords: routeResult.coords,
          elevations: routeResult.elevations ?? [],
          easyScore: routeResult.score ?? 0,
          hardScore: routeResult.score ?? 0,
          distanceMeters: routeResult.distanceMeters,
          durationSeconds: routeResult.durationSeconds,
          segments: routeResult.segments,
          navSteps: routeResult.navSteps ?? [],
        };

        selectedVariantRef.current = "easy";

        variantsRef.current = {
          easy: variant,
          hard: variant,
        };

        drawOverviewRoute(map, variant.coords);
        renderedRouteModeRef.current = "overview";
        syncDestinationMarkerToActiveRouteEndpoint(map, variant);

        emitRouteReady("easy", variant, origin, to, {
          fromName: fromLocation?.name ?? "Current location",
          toName: routeResult.to.name ?? "Nearby Downhill",
        });

        onVariantSelected?.("easy");
        onRouteDrawn?.();

        requestAnimationFrame(() => {
          if (reqId !== routeReqIdRef.current) return;

          const latestMap = mapRef.current;
          if (!latestMap) return;

          renderVariantForZoom(latestMap, variant);
          syncDestinationMarkerToActiveRouteEndpoint(latestMap, variant);

          requestAnimationFrame(() => {
            if (reqId !== routeReqIdRef.current) return;

            onVariantsReady?.();
            onRoutePrepared?.();
          });
        });

        if (limitedOptions) {
          toast("This area has limited downhill-friendly options, so this is the best route we found nearby.");
        } else {
          toast.success("Found a downhill near you!");
        }
      } catch (err: any) {
        if (err?.name === "AbortError") return;

        console.error("[findDownhillNearby effect]", err);
        onRouteFailed?.("Couldn't find a downhill nearby.");
      } finally {
        setRouteBusy(false, reqId);
      }
    }

    void run();
  }, [
    findDownhillNonce,
    fromLocation,
    onDestinationPicked,
    onRouteDrawn,
    onRouteFailed,
    onVariantSelected,
    onVariantsReady,
    onRoutePrepared,
  ]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (!savedRouteToLoad) return;
    return restoreWhenStyleReady(map, () => {
      try {
        loadSavedRoute(map, savedRouteToLoad);
      } catch (err) {
        console.error("[DashboardMap] failed to restore saved route:", err);
        onRouteFailed?.("Couldn't display the restored route. Try opening it from Saved routes.");
      }
    });
  }, [savedRouteToLoad]);

  useEffect(() => {
    const map = mapRef.current;

    if (!map) return;
    if (!routeActive) return;
    if (!selectedVariant) return;

    const v = variantsRef.current;

    if (!v) return;

    const active = selectedVariant === "hard" ? v.hard : v.easy;

    renderVariantForZoom(map, active);
    syncDestinationMarkerToActiveRouteEndpoint(map, active);
  }, [selectedVariant, routeActive]);

  useEffect(() => {
    if (!getMetersToRouteStartRef) return;
    getMetersToRouteStartRef.current = () => {
      const here = latestDeviceLocationRef.current;
      const routeStart = getActiveVariantCoords()?.[0];
      if (!here || !routeStart || locationApproximateRef.current) return null;
      return here.distanceTo(new mapboxgl.LngLat(...routeStart));
    };
    return () => {
      getMetersToRouteStartRef.current = null;
    };
  }, [getMetersToRouteStartRef]);

  useEffect(() => {
    routeActiveRef.current = !!routeActive;
  }, [routeActive]);

  // Guidance keeps coming while the phone is locked during a ride, in the iPhone app
  useEffect(() => {
    setBackgroundLocation(!!isNavigating);
  }, [isNavigating]);

  useEffect(() => () => setBackgroundLocation(false), []);

  useEffect(() => {
    isNavigatingRef.current = !!isNavigating;
    if (isNavigating) closePlaceMenu();

    // Each navigation session judges off-route from scratch
    if (offRouteStateRef.current.isOffRoute) onOffRouteChangeRef.current?.(false);
    offRouteStateRef.current = initialOffRouteState;
    lastOnRouteSegmentIndexRef.current = 0;
    headingToStartRef.current = false;

    const map = mapRef.current;
    if (map) clearRejoin(map);
    if (!map) return;
    syncStartAndYou(map);

    if (isNavigatingRef.current) {
      const here = latestDeviceLocationRef.current;
      const routeStart = getActiveVariantCoords()?.[0];
      const metersToStart = here && routeStart ? here.distanceTo(new mapboxgl.LngLat(...routeStart)) : 0;

      if (here && routeStart && metersToStart > HEAD_TO_START_METERS) {
        headingToStartRef.current = true;
        onHeadToStartChangeRef.current?.(metersToStart);
        // Without directions, a straight dashed line still points the way
        showWayToRoute(map, here, routeStart, () =>
          drawRejoinPath(map, [[here.lng, here.lat], routeStart])
        );
      }

      const latest = latestDeviceLocationRef.current ?? fromMarkerRef.current?.getLngLat();

      if (latest) {
        const puck = ensureNavigationPuck(map, latest);
        puck.getElement().style.removeProperty("display");
        const puckEl = puck.getElement() as HTMLDivElement & {
          __setRotation?: (deg: number) => void;
        };

        // Start from the last known heading (relative to the map, as the GPS watcher does)
        // so the puck doesn't point north and then snap round on the first fix
        const initialHeading = smoothedHeadingRef.current ?? lastResolvedHeadingRef.current ?? 0;
        puckEl.__setRotation?.(initialHeading - map.getBearing());
      }

      fromMarkerRef.current?.getElement().style.removeProperty("display");
      fromMarkerRef.current?.getElement().style.removeProperty("opacity");
      fromMarkerRef.current?.setDraggable(false);
      return;
    }

    const latest = latestDeviceLocationRef.current;
    if (latest && !variantsRef.current && !savedRouteToLoadRef.current && !startPinnedRef.current) {
      ensureFromMarker(map, latest);
    }

    fromMarkerRef.current?.getElement().style.removeProperty("display");
    fromMarkerRef.current?.getElement().style.removeProperty("opacity");
    fromMarkerRef.current?.setDraggable(true);
    navigationPuckRef.current?.getElement().style.setProperty("display", "none");
  }, [isNavigating]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    map.setStyle(
      theme === "dark" ? "mapbox://styles/mapbox/dark-v11" : "mapbox://styles/mapbox/outdoors-v12"
    );
  }, [theme]);

  return (
    <div
      ref={mapContainerRef}
      className="hf-map absolute inset-0 h-full w-full bg-[#e5e3df]"
      style={{ touchAction: "pan-x pan-y", overscrollBehavior: "none" as any }}
    />
  );
}
