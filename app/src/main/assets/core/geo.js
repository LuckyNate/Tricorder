// Places on the Earth and local metres.
//
// Local axes are east, north and up, in metres. This is the only file that
// converts between a latitude/longitude and those metres, and the only file
// that turns a bearing into an east/north step.

(() => {
  'use strict';

  const core = window.TricorderCore || (window.TricorderCore = {});
  const { finite, DEG } = core.math;

  const METERS_PER_DEGREE_LAT = 111320;

  function metresPerDegreeLongitude(latitude) {
    return METERS_PER_DEGREE_LAT * Math.cos(Number(latitude) * DEG);
  }

  // Two places on the Earth to metres east and north of a chosen origin.
  function geoToEnu(originLatitude, originLongitude, latitude, longitude) {
    if (!finite(originLatitude) || !finite(originLongitude)) return null;
    if (!finite(latitude) || !finite(longitude)) return null;
    const originLat = Number(originLatitude);
    const meanLatitude = (originLat + Number(latitude)) * 0.5;
    return {
      east: (Number(longitude) - Number(originLongitude)) * metresPerDegreeLongitude(meanLatitude),
      north: (Number(latitude) - originLat) * METERS_PER_DEGREE_LAT
    };
  }

  function enuToGeo(originLatitude, originLongitude, east, north) {
    if (!finite(originLatitude) || !finite(originLongitude)) return null;
    if (!finite(east) || !finite(north)) return null;
    const originLat = Number(originLatitude);
    const latitude = originLat + Number(north) / METERS_PER_DEGREE_LAT;
    const scale = metresPerDegreeLongitude((originLat + latitude) * 0.5);
    if (!Number.isFinite(scale) || Math.abs(scale) < 1e-6) return null;
    return {
      latitude,
      longitude: Number(originLongitude) + Number(east) / scale
    };
  }

  // Compass bearing: 0 is north, 90 is east, clockwise.
  function bearingFromEastNorth(east, north) {
    if (!finite(east) || !finite(north)) return null;
    return ((Math.atan2(Number(east), Number(north)) / DEG) + 360) % 360;
  }

  function eastNorthFromBearing(bearing, distance) {
    if (!finite(bearing) || !finite(distance)) return null;
    const radians = Number(bearing) * DEG;
    return {
      east: Math.sin(radians) * Number(distance),
      north: Math.cos(radians) * Number(distance)
    };
  }

  core.geo = {
    METERS_PER_DEGREE_LAT,
    metresPerDegreeLongitude,
    geoToEnu,
    enuToGeo,
    bearingFromEastNorth,
    eastNorthFromBearing
  };
})();
