// Edit WORKER_URL after you deploy the Cloudflare Worker (see README).
// It can also be changed in the app: Menu -> Settings -> Worker address.
export const WORKER_URL = "https://roadwatch.squeakymonjuer.workers.dev";

export const DEFAULTS = {
  voice: true,
  voiceName: "",          // empty = best English (Australia) voice
  volume: 1,
  chime: true,
  alertTypes: {
    fixed_speed: true, red_light: true, red_light_speed: true, average_speed: true,
    mobile_speed: true, trailer: true, school_trailer: true, roadworks_camera: true,
    tunnel_speed: true, phone_seatbelt: true, phone_seatbelt_road: true,
    incident: true, report: true,
  },
  includeParked: false,   // Qld 'parked' (inactive) mobile sites
  overSpeed: true,
  overSpeedTol: 3,        // km/h over the limit before the warning sound
  mapStyle: "auto",       // auto | light | dark
  shareReports: true,
  background: true,       // iOS app: keep warning while the screen is off or another app is open
  webcams: true,          // show live traffic camera (picture) locations
  incidentsRadiusKm: 60,
  syncEveryMin: 60,       // the full source check runs at most this often
};

export const STATES = {
  QLD: { name: "Queensland", bbox: [137.99, -29.2, 153.56, -9.0] },
  NSW: { name: "New South Wales + ACT", bbox: [140.99, -37.52, 153.65, -28.15] },
  VIC: { name: "Victoria", bbox: [140.96, -39.17, 149.98, -33.98] },
};

// Where the app itself is hosted (GitHub Pages). Data lives in ./data/.
export const BASE = location.href.replace(/[#?].*$/, "").replace(/[^/]*$/, "");
