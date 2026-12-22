const TOTAL_SEATS = 8;
const QUORUM_MIN = 5;
const STATE_KEY = "cefta:cd:assembly:v1";

const CD_MEMBERS = [
  { id: 1, seat: "Banca 01", role: "Presidente", name: "Luciano Villarreal", isPresident: true },
  { id: 2, seat: "Banca 02", role: "Secretaria General", name: "Florencia Salguero", isPresident: false },
  { id: 3, seat: "Banca 03", role: "Sec. de Asuntos Estudiantiles", name: "Kiara Ibañez", isPresident: false },
  { id: 4, seat: "Banca 04", role: "Sec. de Recreación y Cultura", name: "Guillermo Sosa", isPresident: false },
  { id: 5, seat: "Banca 05", role: "Sec. de Ambiente", name: "Giselle Echegaray", isPresident: false },
  { id: 6, seat: "Banca 06", role: "Sec. de Finanzas", name: "Braian Boissonnet", isPresident: false },
  { id: 7, seat: "Banca 07", role: "Sec. de Prensa y Difusión", name: "Abigail Gómez", isPresident: false },
  { id: 8, seat: "Banca 08", role: "Sec. de Actas", name: "Melisa Robledo", isPresident: false }
];

function getPinMap() {
  // En Vercel cargá ASSEMBLY_PINS_JSON='{"1":"1111","2":"2222",...}'
  if (process.env.ASSEMBLY_PINS_JSON) {
    try {
      return JSON.parse(process.env.ASSEMBLY_PINS_JSON);
    } catch {
      return {};
    }
  }
  return {};
}

function buildDefaultSnapshot() {
  return {
    revision: 1,
    state: {
      topic: "Aprobación del Orden del Día y Resoluciones Ordinarias",
      fase: "espera",
      seats: CD_MEMBERS.map((m) => ({
        id: m.id,
        present: false,
        vote: "none"
      }))
    }
  };
}

async function redisCommand(command) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    throw new Error("Faltan UPSTASH_REDIS_REST_URL o UPSTASH_REDIS_REST_TOKEN en Vercel.");
  }

  const res = await fetch(`${url}/${command.map(encodeURIComponent).join("/")}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store"
  });
  if (!res.ok) throw new Error("Error comunicando con Redis.");
  const data = await res.json();
  return data.result;
}

async function loadSnapshot() {
  const raw = await redisCommand(["GET", STATE_KEY]);
  if (!raw) {
    const initial = buildDefaultSnapshot();
    await redisCommand(["SET", STATE_KEY, JSON.stringify(initial)]);
    return initial;
  }
  return typeof raw === "string" ? JSON.parse(raw) : raw;
}

async function saveSnapshot(snapshot) {
  await redisCommand(["SET", STATE_KEY, JSON.stringify(snapshot)]);
}

function verifyPin(seatId, pin) {
  const pins = getPinMap();
  const expected = pins[String(seatId)];
  return Boolean(expected && String(pin) === String(expected));
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  try {
    let snapshot = await loadSnapshot();

    if (req.method === "GET") {
      return res.status(200).json(snapshot);
    }

    if (req.method !== "POST") {
      return res.status(405).json({ error: "Método no permitido." });
    }

    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const { action, seatId, pin } = body;

    if (!verifyPin(seatId, pin)) {
      return res.status(401).json({ error: "PIN inválido para la banca seleccionada.", state: snapshot.state, revision: snapshot.revision });
    }

    if (action === "checkPin") {
      return res.status(200).json({ ok: true, state: snapshot.state, revision: snapshot.revision });
    }

    const member = CD_MEMBERS.find((m) => m.id === Number(seatId));
    const seat = snapshot.state.seats.find((s) => s.id === Number(seatId));
    if (!member || !seat) {
      return res.status(400).json({ error: "Banca inválida.", state: snapshot.state, revision: snapshot.revision });
    }

    let mutated = false;

    if (action === "attendance") {
      const nextPresent = Boolean(body.present);
      seat.present = nextPresent;
      if (!nextPresent) seat.vote = "none";
      mutated = true;
    } else if (action === "vote") {
      const validVotes = ["A", "N", "AB"];
      if (snapshot.state.fase !== "votacion") {
        return res.status(409).json({ error: "La votación no está abierta.", state: snapshot.state, revision: snapshot.revision });
      }
      if (!seat.present) {
        return res.status(409).json({ error: "Debés dar el presente para votar.", state: snapshot.state, revision: snapshot.revision });
      }
      if (!validVotes.includes(body.vote)) {
        return res.status(400).json({ error: "Tipo de voto inválido.", state: snapshot.state, revision: snapshot.revision });
      }
      if (seat.vote !== "none" && !member.isPresident) {
        return res.status(409).json({ error: "Tu voto ya fue registrado.", state: snapshot.state, revision: snapshot.revision });
      }
      seat.vote = body.vote;
      mutated = true;
    } else if (["phase", "topic", "resetVotes", "resetAssembly"].includes(action)) {
      if (!member.isPresident) {
        return res.status(403).json({ error: "Solo Presidencia puede operar la mesa.", state: snapshot.state, revision: snapshot.revision });
      }

      if (action === "phase") {
        const validPhases = ["espera", "debate", "votacion", "resultado"];
        if (!validPhases.includes(body.phase)) {
          return res.status(400).json({ error: "Fase inválida.", state: snapshot.state, revision: snapshot.revision });
        }
        snapshot.state.fase = body.phase;
        mutated = true;
      } else if (action === "topic") {
        snapshot.state.topic = String(body.topic || "Aprobación de Resoluciones").slice(0, 250);
        mutated = true;
      } else if (action === "resetVotes") {
        snapshot.state.seats.forEach((s) => { s.vote = "none"; });
        mutated = true;
      } else if (action === "resetAssembly") {
        snapshot.state.fase = "espera";
        snapshot.state.seats.forEach((s) => {
          s.present = false;
          s.vote = "none";
        });
        mutated = true;
      }
    } else {
      return res.status(400).json({ error: "Acción no reconocida.", state: snapshot.state, revision: snapshot.revision });
    }

    if (mutated) {
      snapshot.revision += 1;
      await saveSnapshot(snapshot);
    }

    return res.status(200).json({
      ok: true,
      quorumMin: QUORUM_MIN,
      totalSeats: TOTAL_SEATS,
      state: snapshot.state,
      revision: snapshot.revision
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || "Error interno del servidor." });
  }
}
