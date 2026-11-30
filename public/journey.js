const originInput = document.querySelector("#origin");
const destinationInput = document.querySelector("#destination");
const routeResults = document.querySelector("#route-results");
const mapDescription = document.querySelector("#map-description");
const searchButton = document.querySelector("#search-routes");
const timeInput = document.querySelector("#journey-time");

let selectedOrigin = null;
let selectedDestination = null;
let currentTrips = [];
let selectedTrip = 0;

const map = L.map("map", {
  scrollWheelZoom: false
}).setView([25.2048, 55.2708], 11);

L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19,
  attribution: "&copy; OpenStreetMap contributors"
}).addTo(map);

const mapLayer = L.layerGroup().addTo(map);

function escapeHTML(value = "") {
  const element = document.createElement("span");
  element.textContent = String(value);
  return element.innerHTML;
}

function markerIcon(label, color) {
  return L.divIcon({
    className: "",
    html: `
      <div class="map-marker" style="background:${color}">
        ${label}
      </div>
    `,
    iconSize: [32, 32],
    iconAnchor: [16, 16]
  });
}

function fitMap(coordinates) {
  if (!coordinates.length) {
    map.setView([25.2048, 55.2708], 11);
    return;
  }

  if (coordinates.length === 1) {
    map.setView(coordinates[0], 15);
    return;
  }

  map.fitBounds(L.latLngBounds(coordinates), {
    padding: [35, 35],
    maxZoom: 16
  });
}

function showSelectedStops() {
  mapLayer.clearLayers();

  const points = [
    { stop: selectedOrigin, label: "A", color: "#16a34a" },
    { stop: selectedDestination, label: "B", color: "#dc2626" }
  ].filter(item => item.stop?.coordinates);

  for (const item of points) {
    L.marker(item.stop.coordinates, {
      icon: markerIcon(item.label, item.color)
    })
      .addTo(mapLayer)
      .bindPopup(
        `<strong>${item.label}: ${escapeHTML(item.stop.name)}</strong>`
      );
  }

  // This dashed line is only a visual aid before the real route is loaded.
  if (points.length === 2) {
    L.polyline(points.map(item => item.stop.coordinates), {
      dashArray: "7 8",
      color: "#64748b",
      weight: 2
    }).addTo(mapLayer);

    mapDescription.textContent =
      "Verify the A and B pins. The dashed line is not the transit route.";
  }

  fitMap(points.map(item => item.stop.coordinates));
}

/*
 * Call this from your existing suggestion click handlers:
 *
 * buswiseSelectStop("origin", stop);
 * buswiseSelectStop("destination", stop);
 *
 * stop should contain name, stateless/id, and optionally coordinates.
 */
window.buswiseSelectStop = function (field, stop) {
  const selection = {
    id: stop.id || stop.stateless,
    stateless: stop.stateless || stop.id,
    name: stop.name,
    coordinates: stop.coordinates || null
  };

  if (field === "origin") {
    selectedOrigin = selection;
    originInput.value = stop.name;
  } else {
    selectedDestination = selection;
    destinationInput.value = stop.name;
  }

  showSelectedStops();
};

/*
 * Fallback for your current UI if suggestion clicks only populate the input.
 * Change /api/stops below if your existing endpoint has another name.
 */
async function resolveSelection(input, current) {
  if (
    current?.stateless &&
    current.name === input.value.trim()
  ) {
    return current;
  }

  const response = await fetch(
    `/api/stops?q=${encodeURIComponent(input.value.trim())}`
  );

  if (!response.ok) throw new Error("Stop search failed");

  const data = await response.json();
  const suggestions = Array.isArray(data)
    ? data
    : data.stops || data.points || [];

  const exact = suggestions.find(
    stop => stop.name === input.value.trim()
  );

  const stop = exact || suggestions[0];

  if (!stop) {
    throw new Error(`Could not identify "${input.value}".`);
  }

  return {
    id: stop.id || stop.stateless,
    stateless: stop.stateless || stop.id,
    name: stop.name,
    coordinates: stop.coordinates || null
  };
}

function renderRoutes() {
  routeResults.innerHTML = currentTrips.map((trip, index) => `
    <article
      class="route-card ${index === selectedTrip ? "selected" : ""}"
      data-trip="${index}"
      tabindex="0"
      role="button"
      aria-label="Show journey ${index + 1} on map"
    >
      <div class="route-summary">
        <span>
          ${escapeHTML(trip.departure)} → ${escapeHTML(trip.arrival)}
        </span>
        <span>${escapeHTML(trip.duration)}</span>
        <span>
          ${trip.interchanges}
          interchange${trip.interchanges === 1 ? "" : "s"}
        </span>
      </div>

      ${index === selectedTrip ? trip.legs.map(leg => `
        <div class="route-leg">
          <strong>
            ${leg.walking
              ? `Walk ${leg.duration} min`
              : `${escapeHTML(leg.mode)} ${escapeHTML(leg.line)}`}
          </strong>

          <div>
            ${escapeHTML(leg.from?.name)}
            ${leg.from?.platform
              ? ` · Platform ${escapeHTML(leg.from.platform)}`
              : ""}
          </div>

          <div>↓</div>

          <div>
            ${escapeHTML(leg.to?.name)}
            ${leg.to?.platform
              ? ` · Platform ${escapeHTML(leg.to.platform)}`
              : ""}
          </div>

          ${leg.destination
            ? `<small>Towards ${escapeHTML(leg.destination)}</small>`
            : ""}
        </div>
      `).join("") : ""}
    </article>
  `).join("");

  document.querySelectorAll("[data-trip]").forEach(card => {
    const choose = () => {
      selectedTrip = Number(card.dataset.trip);
      renderRoutes();
      drawTrip(currentTrips[selectedTrip]);
    };

    card.addEventListener("click", choose);

    card.addEventListener("keydown", event => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        choose();
      }
    });
  });
}

function drawTrip(trip) {
  mapLayer.clearLayers();
  const bounds = [];

  trip.legs.forEach(leg => {
    if (leg.path.length > 1) {
      L.polyline(leg.path, {
        color: leg.walking ? "#64748b" : "#2563eb",
        weight: leg.walking ? 3 : 5,
        opacity: 0.85,
        dashArray: leg.walking ? "6 8" : null
      }).addTo(mapLayer);

      bounds.push(...leg.path);
    }

    // Show intermediate stops as smaller dots.
    for (const stop of leg.stops) {
      if (!stop.coordinates) continue;

      L.circleMarker(stop.coordinates, {
        radius: 4,
        color: "#fff",
        weight: 2,
        fillColor: "#1e40af",
        fillOpacity: 1
      })
        .addTo(mapLayer)
        .bindPopup(escapeHTML(stop.name));
    }
  });

  const first = trip.legs[0]?.from;
  const last = trip.legs[trip.legs.length - 1]?.to;

  if (first?.coordinates) {
    L.marker(first.coordinates, {
      icon: markerIcon("A", "#16a34a")
    })
      .addTo(mapLayer)
      .bindPopup(`Start: ${escapeHTML(first.name)}`);

    bounds.push(first.coordinates);
  }

  if (last?.coordinates) {
    L.marker(last.coordinates, {
      icon: markerIcon("B", "#dc2626")
    })
      .addTo(mapLayer)
      .bindPopup(`End: ${escapeHTML(last.name)}`);

    bounds.push(last.coordinates);
  }

  fitMap(bounds);

  mapDescription.textContent =
    "Check the green A start pin, red B destination pin, route, and transfer points.";
}

searchButton.addEventListener("click", async () => {
  if (!originInput.value.trim() || !destinationInput.value.trim()) {
    routeResults.textContent =
      "Enter and select both locations first.";
    return;
  }

  searchButton.disabled = true;
  searchButton.textContent = "Finding routes…";
  routeResults.textContent = "";

  try {
    selectedOrigin = await resolveSelection(
      originInput,
      selectedOrigin
    );

    selectedDestination = await resolveSelection(
      destinationInput,
      selectedDestination
    );

    const now = new Date();

    const date = [
      now.getFullYear(),
      String(now.getMonth() + 1).padStart(2, "0"),
      String(now.getDate()).padStart(2, "0")
    ].join("");

    const time = (timeInput.value || "09:00").replace(":", "");

    const query = new URLSearchParams({
      origin: selectedOrigin.stateless,
      destination: selectedDestination.stateless,
      date,
      time,
      when: "dep"
    });

    const response = await fetch(`/api/journey?${query}`);
    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.error || "Journey search failed");
    }

    currentTrips = data.trips;
    selectedTrip = 0;

    renderRoutes();
    drawTrip(currentTrips[0]);
  } catch (error) {
    routeResults.textContent = error.message;
  } finally {
    searchButton.disabled = false;
    searchButton.textContent = "Find routes";
  }
});