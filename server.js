const express = require("express");
const path = require("path");

const app = express();

const PORT = process.env.PORT || 3000;
const WOJHATI_BASE = "http://api.wojhati.rta.ae/dub";

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

function asArray(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function parseCoordinates(value) {
  if (!value) return null;

  const parts = String(value).split(",");

  if (parts.length < 2) return null;

  const rawLon = Number(parts[0]);
  const rawLat = Number(parts[1]);

  if (!Number.isFinite(rawLon) || !Number.isFinite(rawLat)) {
    return null;
  }

  // Wojhati normally returns WGS84 coordinates multiplied by 1,000,000.
  const candidates = [
    [rawLat / 1_000_000, rawLon / 1_000_000],
    [rawLat, rawLon]
  ];

  for (const [lat, lon] of candidates) {
    // Restrict results to the UAE region so invalid coordinates are not mapped.
    if (
      Number.isFinite(lat) &&
      Number.isFinite(lon) &&
      lat >= 22 &&
      lat <= 27 &&
      lon >= 50 &&
      lon <= 58
    ) {
      return [lat, lon];
    }
  }

  return null;
}

async function requestWojhati(endpoint, params) {
  const url = `${WOJHATI_BASE}/${endpoint}?${params.toString()}`;

  console.log(`[Wojhati] ${url}`);

  let response;

  try {
    response = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": "BusWise-Dubai/1.0"
      },
      signal: AbortSignal.timeout(30000)
    });
  } catch (error) {
    if (error.name === "TimeoutError") {
      throw new Error("Wojhati did not respond within 30 seconds.");
    }

    throw new Error(`Could not connect to Wojhati: ${error.message}`);
  }

  const text = await response.text();

  if (!response.ok) {
    console.error("[Wojhati response]", text.slice(0, 500));
    throw new Error(`Wojhati returned HTTP ${response.status}.`);
  }

  try {
    return JSON.parse(text);
  } catch {
    console.error("[Wojhati non-JSON response]", text.slice(0, 500));
    throw new Error("Wojhati returned a response that was not valid JSON.");
  }
}

function simplifyPoint(point) {
  if (!point) return null;

  return {
    id: String(point.ref?.id || point.stateless || ""),
    name: point.name || point.nameWithPlace || point.object || "",
    place: point.place || point.ref?.place || "",
    platform:
      point.platformName ||
      point.ref?.platform ||
      "",
    time: point.dateTime?.time || "",
    coordinates:
      parseCoordinates(point.ref?.coords) ||
      parseCoordinates(point.coords)
  };
}

/*
 * Stop search used by the From/To dropdowns.
 * Example: /api/stops?q=Ghubaiba
 */
app.get("/api/stops", async (req, res) => {
  const query =
    typeof req.query.q === "string"
      ? req.query.q.trim()
      : "";

  if (query.length < 2) {
    return res.json([]);
  }

  const params = new URLSearchParams({
    language: "en",
    outputFormat: "JSON",
    locationServerActive: "1",
    stateless: "1",
    type_sf: "any",
    anyObjFilter_sf: "2",
    name_sf: query,
    coordOutputFormat: "WGS84"
  });

  try {
    const data = await requestWojhati(
      "XML_STOPFINDER_REQUEST",
      params
    );

    const rawPoints =
      data.stopFinder?.points?.point ||
      data.stopFinder?.points ||
      data.stopFinder ||
      [];

    const points = asArray(rawPoints);
    const seen = new Set();

    const stops = points
      .filter(point => point && typeof point === "object")
      .map(point => ({
        id: String(
          point.stateless ||
          point.ref?.id ||
          ""
        ),
        name:
          point.name ||
          point.nameWithPlace ||
          point.object ||
          "",
        place:
          point.ref?.place ||
          point.place ||
          "",
        coords:
          point.ref?.coords ||
          point.coords ||
          null
      }))
      .filter(stop => {
        if (!stop.id || !stop.name) return false;

        const key = `${stop.id}:${stop.name}`;

        if (seen.has(key)) return false;

        seen.add(key);
        return true;
      });

    res.json(stops);
  } catch (error) {
    console.error("[Stop search failed]", error);

    res.status(502).json({
      error: "Wojhati stop search could not be reached.",
      details: error.message
    });
  }
});

/*
 * Journey search used by the Find routes button.
 *
 * Example:
 * /api/journey?origin=3503850&destination=3501040
 * &date=20261201&time=0900&when=dep
 */
app.get("/api/journey", async (req, res) => {
  const origin =
    typeof req.query.origin === "string"
      ? req.query.origin.trim()
      : "";

  const destination =
    typeof req.query.destination === "string"
      ? req.query.destination.trim()
      : "";

  const date =
    typeof req.query.date === "string"
      ? req.query.date.replaceAll("-", "")
      : "";

  const time =
    typeof req.query.time === "string"
      ? req.query.time.replace(":", "")
      : "";

  const when = req.query.when === "arr" ? "arr" : "dep";

  if (!origin || !destination) {
    return res.status(400).json({
      error: "Select both an origin and destination."
    });
  }

  if (!/^\d{8}$/.test(date)) {
    return res.status(400).json({
      error: "The journey date must use YYYYMMDD format."
    });
  }

  if (!/^\d{4}$/.test(time)) {
    return res.status(400).json({
      error: "The journey time must use HHmm format."
    });
  }

  const params = new URLSearchParams({
    language: "en",
    outputFormat: "JSON",

    name_origin: origin,
    type_origin: "any",

    name_destination: destination,
    type_destination: "any",

    itdDate: date,
    itdTime: time,
    itdTripDateTimeDepArr: when,

    coordOutputFormat: "WGS84",
    calcNumberOfTrips: "4"
  });

  try {
    const data = await requestWojhati(
      "XML_TRIP_REQUEST2",
      params
    );

    const trips = asArray(data.trips)
      .map((trip, tripIndex) => {
        const legs = asArray(trip.legs)
          .map(leg => {
            const points = asArray(leg.points);

            const walking =
              String(leg.mode?.type) === "99" ||
              String(leg.mode?.code) === "-1";

            const pathCoordinates = String(leg.path || "")
              .trim()
              .split(/\s+/)
              .map(parseCoordinates)
              .filter(Boolean);

            // Fall back to the endpoints if a detailed path is unavailable.
            if (pathCoordinates.length === 0) {
              for (const point of points) {
                const coordinates =
                  parseCoordinates(point.ref?.coords) ||
                  parseCoordinates(point.coords);

                if (coordinates) {
                  pathCoordinates.push(coordinates);
                }
              }
            }

            return {
              walking,
              duration: Number(leg.timeMinute) || 0,
              line:
                leg.mode?.number ||
                leg.mode?.symbol ||
                "",
              mode: walking
                ? "Walk"
                : leg.mode?.product || "Transit",
              destination: leg.mode?.destination || "",

              from: simplifyPoint(points[0]),
              to: simplifyPoint(points[points.length - 1]),

              stops: asArray(leg.stopSeq).map(stop => ({
                name: stop.name || "",
                platform: stop.platformName || "",
                coordinates:
                  parseCoordinates(stop.ref?.coords) ||
                  parseCoordinates(stop.coords)
              })),

              path: pathCoordinates
            };
          })
          .filter(leg => leg.from || leg.to);

        return {
          id: tripIndex,
          duration: trip.duration || "",
          interchanges: Number(trip.interchange) || 0,
          departure: legs[0]?.from?.time || "",
          arrival: legs[legs.length - 1]?.to?.time || "",
          legs
        };
      })
      .filter(trip => trip.legs.length > 0);

    if (!trips.length) {
      console.log(
        "[Journey] No trips returned. Wojhati response keys:",
        Object.keys(data)
      );

      return res.status(404).json({
        error:
          "No journeys found. Try another time or choose different stop suggestions."
      });
    }

    console.log(`[Journey] Returning ${trips.length} trips.`);

    res.json({ trips });
  } catch (error) {
    console.error("[Journey request failed]", error);

    res.status(502).json({
      error: "Wojhati could not calculate this journey right now.",
      details: error.message
    });
  }
});

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    wojhatiBase: WOJHATI_BASE
  });
});

app.use("/api", (req, res) => {
  res.status(404).json({
    error: `API route not found: ${req.method} ${req.originalUrl}`
  });
});

app.listen(PORT, () => {
  console.log(`BusWise Dubai running at http://localhost:${PORT}`);
});