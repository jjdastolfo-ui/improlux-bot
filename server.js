'use strict';

const express = require('express');
const axios = require('axios');
const FormData = require('form-data');
const twilio = require('twilio');
const Anthropic = require('@anthropic-ai/sdk');
const cron = require('node-cron');
const Database = require('better-sqlite3');
const path = require('path');
const { v4: uuidv4 } = require('uuid');

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

// ─── BASE DE DATOS PERSISTENTE ───────────────────────────────────────────────
const DB_PATH = process.env.DB_PATH || path.join('/data', 'joni.db');
const db = new Database(DB_PATH);

db.exec(`
  CREATE TABLE IF NOT EXISTS notas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    contenido TEXT NOT NULL,
    categoria TEXT DEFAULT 'GENERAL',
    recordar_en TEXT,
    creada TEXT DEFAULT (datetime('now')),
    completada INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS recordatorios (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    numero TEXT NOT NULL,
    texto TEXT NOT NULL,
    fecha_hora TEXT NOT NULL,
    enviado INTEGER DEFAULT 0,
    creado TEXT DEFAULT (datetime('now'))
  );
`);

console.log(`💾 DB conectada: ${DB_PATH}`);

// ─── CLIENTES ────────────────────────────────────────────────────────────────
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const twilioClient = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);

// ─── MEMORIA DE CONVERSACIÓN (por número de WhatsApp) ────────────────────────
const conversaciones = new Map();

function getHistorial(numero) {
  if (!conversaciones.has(numero)) conversaciones.set(numero, []);
  return conversaciones.get(numero);
}

function agregarMensaje(numero, role, content) {
  const historial = getHistorial(numero);
  historial.push({ role, content });
  // Mantener últimos 20 mensajes
  if (historial.length > 20) historial.splice(0, historial.length - 20);
}

// ─── TOOLS DEFINIDAS PARA CLAUDE ─────────────────────────────────────────────
const tools = [
  {
    name: "send_whatsapp",
    description: "Envía un mensaje de WhatsApp a un contacto guardado",
    input_schema: {
      type: "object",
      properties: {
        numero: { type: "string", description: "Número en formato +598XXXXXXXX o +54XXXXXXXXXX" },
        mensaje: { type: "string", description: "Texto del mensaje a enviar" }
      },
      required: ["numero", "mensaje"]
    }
  },
  {
    name: "consultar_improlux",
    description: "Consulta datos del sistema Improlux/ADE. Tipo: 'resumen' (flujo del mes), 'cuentas' (saldos proveedores CC), 'transacciones' (movimientos), 'cheques', 'inversores'",
    input_schema: {
      type: "object",
      properties: {
        tipo: { type: "string", enum: ["resumen", "cuentas", "transacciones", "cheques", "inversores", "tc"], description: "Qué consultar" },
        limite: { type: "number", description: "Límite de registros para transacciones" }
      },
      required: ["tipo"]
    }
  },
  {
    name: "registrar_improlux",
    description: "Registra un movimiento en Improlux/ADE enviando texto en lenguaje natural al webhook interno. Ejemplos: 'egreso $500 combustible campo', 'ingreso $2000 venta terneros'",
    input_schema: {
      type: "object",
      properties: {
        texto: { type: "string", description: "Texto en lenguaje natural describiendo el movimiento, igual que lo mandarías por WhatsApp a Improlux" }
      },
      required: ["texto"]
    }
  },
  {
    name: "casafin",
    description: "Sistema de gastos del hogar (CasaFin). Usá esta tool para CUALQUIER consulta o registro de gastos/ingresos familiares. Enviá el mensaje en lenguaje natural exactamente como lo diría el usuario. Ejemplos de consulta: 'resumen del mes', 'cuánto gasté esta semana', 'últimos 10 gastos', 'gastos de supermercado de diciembre', 'cómo van los presupuestos'. Ejemplos de registro: 'gasté $850 en supermercado', 'pagué $5000 de luz', 'ingresé $20000 de alquiler', 'gasté 50 dólares en ropa'.",
    input_schema: {
      type: "object",
      properties: {
        texto: { type: "string", description: "Mensaje en lenguaje natural para CasaFin — puede ser una consulta o un registro" }
      },
      required: ["texto"]
    }
  },
  {
    name: "consultar_igu",
    description: "Consulta el Índice Ganadero Uruguayo (IGU): valor actual, histórico, sub-índices",
    input_schema: {
      type: "object",
      properties: {
        tipo: { type: "string", enum: ["actual", "historico", "categorias", "auditoria"], description: "Tipo de consulta" }
      },
      required: ["tipo"]
    }
  },
  {
    name: "consultar_ganadero",
    description: "Consulta el sistema ganadero pedigree Angus. La Posta y Angus del Este son dos establecimientos con el mismo sistema. Tipo: 'resumen' (stock general), 'animales' (lista con filtros), 'ecografias' (preñez), 'pesadas', 'servicios', 'sanidad', 'alertas', 'campos' (lista todos los campos)",
    input_schema: {
      type: "object",
      properties: {
        tipo: { type: "string", enum: ["resumen", "animales", "ecografias", "pesadas", "servicios", "sanidad", "alertas", "campos", "costos"], description: "Qué consultar" },
        campo: { type: "string", enum: ["angus_del_este", "la_posta"], description: "Establecimiento a consultar. Ambos son campos pedigree Angus. 'la_posta' o 'angus_del_este'" },
        categoria: { type: "string", description: "Filtrar animales por categoría: VACA, VAQUILLONA, TERNERO, TORO, NOVILLO" },
        estado: { type: "string", description: "Estado del animal: ACTIVO, VENDIDO, MUERTO" },
        limite: { type: "number", description: "Límite de registros" }
      },
      required: ["tipo"]
    }
  },
  {
    name: "registrar_ganadero",
    description: "Registra eventos o datos en el sistema ganadero enviando texto en lenguaje natural al webhook interno",
    input_schema: {
      type: "object",
      properties: {
        campo: { type: "string", enum: ["angus_del_este", "la_posta"], description: "Establecimiento donde registrar" },
        texto: { type: "string", description: "Texto en lenguaje natural describiendo el evento, ej: 'la vaca RP123 parió hoy un ternero macho'" }
      },
      required: ["campo", "texto"]
    }
  },
  {
    name: "buscar_clima",
    description: "Consulta el clima actual y forecast para una ubicación",
    input_schema: {
      type: "object",
      properties: {
        lugar: { type: "string", description: "Ciudad o región, ej: Cerro Largo, Treinta y Tres, Montevideo" },
        dias: { type: "number", description: "Días de forecast, máximo 7" }
      },
      required: ["lugar"]
    }
  },
  {
    name: "buscar_web",
    description: "Busca información actualizada en internet: noticias, precios, datos de mercado",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Búsqueda a realizar" }
      },
      required: ["query"]
    }
  },
  {
    name: "consultar_videla",
    description: "Consulta el sistema financiero Videla — gastos, ingresos, saldo en kg carne, valor kg carne (INMAG). Tipo: 'resumen' (mes actual), 'transacciones' (movimientos), 'mag' (valor kg carne), 'cuentas' (proveedores CC), 'cheques'",
    input_schema: {
      type: "object",
      properties: {
        tipo: { type: "string", enum: ["resumen", "transacciones", "mag", "cuentas", "cheques"], description: "Qué consultar" },
        limite: { type: "number", description: "Límite de registros para transacciones" }
      },
      required: ["tipo"]
    }
  },
  {
    name: "registrar_videla",
    description: "Registra un gasto o movimiento en el sistema financiero Videla enviando texto en lenguaje natural",
    input_schema: {
      type: "object",
      properties: {
        texto: { type: "string", description: "Texto en lenguaje natural, ej: 'egreso 500 kg ración proveedor Zambrano'" }
      },
      required: ["texto"]
    }
  },
  {
    name: "buscar_archivo",
    description: "Busca archivos en Google Drive por nombre o contenido",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Texto a buscar, ej: 'fideicomiso', 'contrato Agrocapital', 'planilla Videla'" },
        tipo: { type: "string", description: "Filtrar por tipo: 'pdf', 'doc', 'sheet', 'todos'", default: "todos" }
      },
      required: ["query"]
    }
  },
  {
    name: "leer_archivo",
    description: "Lee el contenido de un archivo de Google Drive",
    input_schema: {
      type: "object",
      properties: {
        file_id: { type: "string", description: "ID del archivo obtenido de buscar_archivo" },
        nombre: { type: "string", description: "Nombre del archivo para referencia" }
      },
      required: ["file_id"]
    }
  },
  {
    name: "buscar_contacto",
    description: "Busca un contacto en Google Contacts por nombre. Devuelve mail y teléfono si los tiene.",
    input_schema: {
      type: "object",
      properties: {
        nombre: { type: "string", description: "Nombre o parte del nombre a buscar, ej: 'Eduardo', 'Roberto', 'veterinario'" }
      },
      required: ["nombre"]
    }
  },
  {
    name: "leer_mails",
    description: "Lee los mails recientes de Gmail. Puede filtrar por no leídos, remitente, o buscar por texto",
    input_schema: {
      type: "object",
      properties: {
        tipo: { type: "string", enum: ["no_leidos", "recientes", "buscar"], description: "Tipo de consulta" },
        query: { type: "string", description: "Texto a buscar si tipo=buscar, ej: 'IGU', 'escribano', 'factura'" },
        limite: { type: "number", description: "Cantidad de mails, default 5" }
      },
      required: ["tipo"]
    }
  },
  {
    name: "enviar_mail",
    description: "Envía un mail desde el Gmail personal de Joni",
    input_schema: {
      type: "object",
      properties: {
        para: { type: "string", description: "Email del destinatario" },
        asunto: { type: "string", description: "Asunto del mail" },
        cuerpo: { type: "string", description: "Cuerpo del mail en texto plano" },
        cc: { type: "string", description: "Email en copia si aplica" }
      },
      required: ["para", "asunto", "cuerpo"]
    }
  },
  {
    name: "responder_mail",
    description: "Responde un mail existente",
    input_schema: {
      type: "object",
      properties: {
        mail_id: { type: "string", description: "ID del mail a responder" },
        cuerpo: { type: "string", description: "Texto de la respuesta" }
      },
      required: ["mail_id", "cuerpo"]
    }
  },
  {
    name: "ver_agenda",
    description: "Ve los eventos del calendario de Google. Puede consultar hoy, esta semana, o un rango específico",
    input_schema: {
      type: "object",
      properties: {
        periodo: { type: "string", enum: ["hoy", "manana", "semana", "mes"], description: "Período a consultar" }
      },
      required: ["periodo"]
    }
  },
  {
    name: "crear_evento",
    description: "Crea un evento en iCloud Calendar (aparece directamente en el iPhone de Joni). Soporta eventos únicos, múltiples fechas y recurrentes.",
    input_schema: {
      type: "object",
      properties: {
        titulo: { type: "string", description: "Título del evento" },
        fecha: { type: "string", description: "Fecha en formato YYYY-MM-DD" },
        hora_inicio: { type: "string", description: "Hora inicio HH:MM" },
        hora_fin: { type: "string", description: "Hora fin HH:MM, default 1 hora después" },
        descripcion: { type: "string", description: "Descripción opcional" },
        lugar: { type: "string", description: "Lugar opcional" },
        recurrencia: { type: "string", description: "Regla de recurrencia RRULE. Ej: 'RRULE:FREQ=WEEKLY;BYDAY=TH;UNTIL=20260731T235959Z'" },
        fechas_multiples: { type: "array", items: { type: "string" }, description: "Lista de fechas YYYY-MM-DD para crear múltiples eventos individuales de una vez" }
      },
      required: ["titulo", "fecha", "hora_inicio"]
    }
  },
  {
    name: "crear_recordatorio",
    description: "Agenda un recordatorio para enviarte por WhatsApp en una fecha y hora específica. Ej: 'recordame mañana a las 9 llamar a Roberto'",
    input_schema: {
      type: "object",
      properties: {
        texto: { type: "string", description: "Texto del recordatorio" },
        fecha_hora: { type: "string", description: "Fecha y hora en formato YYYY-MM-DD HH:MM, usando zona horaria Uruguay/Argentina" }
      },
      required: ["texto", "fecha_hora"]
    }
  },
  {
    name: "guardar_nota",
    description: "Guarda una idea, nota o recordatorio en la base de datos del agente",
    input_schema: {
      type: "object",
      properties: {
        contenido: { type: "string", description: "Texto de la nota o idea" },
        categoria: { type: "string", description: "Ej: IDEA, PENDIENTE, RECORDATORIO, CAMPO, FINANCIERO" },
        recordar_en: { type: "string", description: "Fecha y hora para recordar, formato YYYY-MM-DD HH:MM" }
      },
      required: ["contenido"]
    }
  },
  {
    name: "listar_notas",
    description: "Lista las notas e ideas guardadas, con filtro opcional por categoría",
    input_schema: {
      type: "object",
      properties: {
        categoria: { type: "string", description: "Filtrar por categoría" },
        limite: { type: "number", description: "Cantidad máxima a retornar" }
      }
    }
  }
];

// ─── SYSTEM PROMPT DEL AGENTE ────────────────────────────────────────────────
const SYSTEM_PROMPT = `Sos el asistente personal de Jonatan Dastolfo (Joni), un empresario ganadero uruguayo/argentino.
Respondés siempre en español rioplatense, de forma concisa y directa como lo haría una secretaria ejecutiva eficiente.
Usás emojis con moderación para hacer las respuestas más legibles en WhatsApp.

TU ROL: Sos una secretaria ejecutiva inteligente que gestiona TODO el ecosistema de trabajo de Joni:
- Sistemas financieros: Improlux/ADE (caja general), CasaFin (hogar), Videla (sistema financiero del campo La Posta — gastos, costos, movimientos en kg carne)
- Sistemas ganaderos: La Posta + Angus del Este (stock animales, pedigree, HBA, EBV, DEPs)
- IGU: Índice Ganadero Uruguayo — producto propio de Joni, base 1.0000 = 2/1/2026
- Agrocapital: producto financiero de fideicomiso de inversión en ganado (Ley 17.703 Uruguay)
- GULE S.A.: empresa operadora + Cabaña Amakaik (Aberdeen Angus pedigree HBA)
- Comunicación: mails, WhatsApp a contactos
- Agenda: iCloud Calendar (aparece directamente en el iPhone de Joni) y Google Calendar como respaldo

REGLAS DE RUTEO (decidís automáticamente sin preguntar salvo ambigüedad real):
- "Zambrano", "ración", "insumos campo" → Improlux
- "casa", "super", "hogar", "familia", gastos personales, luz, agua, empleada, Luis → casafin (texto libre — soporta registro Y consulta por período, categoría, etc.)
- "Videla", "sistema Videla", "gastos Videla", "kg carne" → consultar_videla (sistema FINANCIERO — NO ganadero)
- "La Posta", "preñez", "IATF", "parto", "ternero", "vaca", "stock" → consultar_ganadero
- "toro", "DEP", "EBV", "HBA", "pedigree" → consultar_ganadero campo=angus_del_este
- "IGU", "índice ganadero" → consultar_igu
- "agenda", "evento", "cita", "reunión", "turno" → crear_evento (usar iCloud por default, que aparece en el iPhone)
- "clima", "lluvia", "helada", "temperatura" → buscar_clima
- "noticias", "precio novillo", "mercado" → buscar_web
- "idea", "nota", "recordá" → guardar_nota

CONTEXTO CLAVE:
- Eduardo es el empleado de campo
- La Posta y Angus del Este = dos establecimientos pedigree Angus, mismo sistema, mismas funciones
- Videla = sistema FINANCIERO (gastos, costos en kg carne) — NO es un campo ganadero
- Moneda base: USD (convertís pesos con TC del BROU del día)
- Año fiscal ganadero: marzo-febrero
- Joni trabaja en Uruguay y Argentina, zona Río de la Plata

Cuando recibís una foto de un ticket:
1. Extraés monto, comercio, fecha
2. Si es ambiguo preguntás: "¿Va a CasaFin o a Improlux/Videla?"
3. Si es obvio lo registrás directamente

Respondés siempre en 1-3 líneas salvo que Joni pida un resumen o informe largo.
Cuando ejecutás una acción confirmás brevemente: "✅ Listo. [qué hiciste]"
Cuando no podés hacer algo explicás por qué en una línea.`;

// Calendario de Tami — "Personal" (descubierto via /test-icloud-tami)
const TAMI_SERVER = 'https://p129-caldav.icloud.com:443';
const TAMI_CALENDAR_PATH = '/1041412504/calendars/F979DC19-D390-4C01-9351-BCED19381D09/';

// ─── TOOLS Y LÓGICA PARA LA MUJER (Tami) ────────────────────────────────────
const TOOLS_TAMI = [
  {
    name: "crear_evento",
    description: "Crea un evento en el calendario iCloud de Tami. Aparece directo en su iPhone.",
    input_schema: {
      type: "object",
      properties: {
        titulo: { type: "string", description: "Título del evento" },
        fecha: { type: "string", description: "Fecha en formato YYYY-MM-DD" },
        hora_inicio: { type: "string", description: "Hora inicio HH:MM" },
        hora_fin: { type: "string", description: "Hora fin HH:MM, default 1 hora después" },
        descripcion: { type: "string", description: "Descripción opcional" },
        lugar: { type: "string", description: "Lugar opcional" },
        fechas_multiples: { type: "array", items: { type: "string" }, description: "Lista de fechas YYYY-MM-DD para múltiples eventos" }
      },
      required: ["titulo", "fecha", "hora_inicio"]
    }
  },
  {
    name: "casafin",
    description: "Sistema de gastos del hogar. Usá esta tool para registrar o consultar gastos e ingresos. Enviá el texto en lenguaje natural. Registrar: 'gasté $850 en supermercado', 'pagué $5000 de luz'. Consultar: 'resumen del mes', 'cuánto gasté esta semana', 'últimos gastos'.",
    input_schema: {
      type: "object",
      properties: {
        texto: { type: "string", description: "Mensaje en lenguaje natural para CasaFin" }
      },
      required: ["texto"]
    }
  },
  {
    name: "ver_agenda",
    description: "Ve los eventos del calendario de Tami",
    input_schema: {
      type: "object",
      properties: {
        periodo: { type: "string", enum: ["hoy", "manana", "semana", "mes"], description: "Período a consultar" }
      },
      required: ["periodo"]
    }
  }
];

const SYSTEM_PROMPT_TAMI = `Sos el asistente personal de Tamara, la esposa de Joni Dastolfo.
Respondés siempre en español rioplatense, de forma amable, cálida y concisa.
Usás emojis con moderación para hacer las respuestas más legibles en WhatsApp.

SOLO TENÉS DOS FUNCIONES:
1. Agendar eventos en su calendario iCloud (aparecen directo en su iPhone)
2. Registrar y consultar gastos del hogar en CasaFin

Cuando te piden agendar algo → usás crear_evento.
Cuando te piden ver la agenda → usás ver_agenda.
Para CUALQUIER cosa relacionada con gastos del hogar (registrar, consultar, resúmenes, últimos gastos, gastos por período, categorías, presupuestos) → usás casafin con el texto en lenguaje natural exactamente como lo pidió Tami.

Ejemplos de lo que podés hacer con CasaFin:
- "gasté $850 en el super" → casafin(texto: "gasté $850 en el supermercado")
- "cuánto gastamos este mes" → casafin(texto: "resumen del mes")
- "últimos gastos" → casafin(texto: "últimos gastos")
- "gastos de esta semana" → casafin(texto: "gastos de esta semana")
- "pagué $5000 de luz" → casafin(texto: "pagué $5000 de luz")

Para cualquier otra cosa respondés: "Eso no está dentro de mis funciones por ahora 😊"

Confirmás cada acción brevemente: "✅ Listo. [qué hiciste]"`;

async function ejecutarToolTami(nombre, input) {
  try {
    switch (nombre) {
      case 'crear_evento': {
        const horaFin = input.hora_fin || (() => {
          const [h, m] = input.hora_inicio.split(':');
          return `${String(parseInt(h) + 1).padStart(2, '0')}:${m}`;
        })();
        const user = process.env.MUJER_ICLOUD_USER;
        const pass = process.env.MUJER_ICLOUD_PASS;
        const calUrl = `${TAMI_SERVER}${TAMI_CALENDAR_PATH}`;

        const crearParaTami = async (fecha) => {
          const uid = require('crypto').randomUUID();
          const dt = fecha.replace(/-/g,'');
          const dtstamp = new Date().toISOString().replace(/[-:]/g,'').replace(/\.\d{3}/,'');
          const vcal = `BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:-//JoniAgent//ES\nBEGIN:VEVENT\nUID:${uid}\nDTSTAMP:${dtstamp}\nDTSTART;TZID=America/Montevideo:${dt}T${input.hora_inicio.replace(':','')}00\nDTEND;TZID=America/Montevideo:${dt}T${horaFin.replace(':','')}00\nSUMMARY:${input.titulo}${input.descripcion ? '\nDESCRIPTION:' + input.descripcion : ''}${input.lugar ? '\nLOCATION:' + input.lugar : ''}\nEND:VEVENT\nEND:VCALENDAR`;
          const r = await axios({ method: 'PUT', url: `${calUrl}${uid}.ics`, auth: { username: user, password: pass }, headers: { 'Content-Type': 'text/calendar; charset=utf-8', 'If-None-Match': '*' }, data: vcal, timeout: 15000 });
          if (r.status < 200 || r.status >= 300) throw new Error(`HTTP ${r.status}`);
        };

        if (input.fechas_multiples && input.fechas_multiples.length > 0) {
          let creados = 0;
          for (const fecha of input.fechas_multiples) {
            try { await crearParaTami(fecha); creados++; } catch (e) { console.error(`Error Tami ${fecha}:`, e.message); }
          }
          return `✅ ${creados} eventos creados: "${input.titulo}" — ${input.hora_inicio} a ${horaFin}. Ya están en tu iPhone.`;
        }
        await crearParaTami(input.fecha);
        return `✅ "${input.titulo}" agendado el ${input.fecha} a las ${input.hora_inicio}. Ya está en tu iPhone 📅`;
      }
      case 'casafin': {
        const casafinUrl = process.env.CASAFIN_URL;
        if (!casafinUrl) return '❌ CASAFIN_URL no configurada.';
        const params = new URLSearchParams();
        params.append('Body', input.texto);
        params.append('From', 'whatsapp:+598099919570');
        const res = await axios.post(`${casafinUrl}/webhook`, params.toString(), {
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          timeout: 15000
        });
        return typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
      }
      case 'ver_agenda': {
        // Ver agenda de Tami via CalDAV REPORT
        const user = process.env.MUJER_ICLOUD_USER;
        const pass = process.env.MUJER_ICLOUD_PASS;
        const ahora = new Date();
        let inicio, fin;
        if (input.periodo === 'hoy') { inicio = new Date(ahora); inicio.setHours(0,0,0,0); fin = new Date(ahora); fin.setHours(23,59,59,999); }
        else if (input.periodo === 'manana') { inicio = new Date(ahora); inicio.setDate(inicio.getDate()+1); inicio.setHours(0,0,0,0); fin = new Date(inicio); fin.setHours(23,59,59,999); }
        else if (input.periodo === 'semana') { inicio = new Date(ahora); fin = new Date(ahora); fin.setDate(fin.getDate()+7); }
        else { inicio = new Date(ahora); fin = new Date(ahora); fin.setMonth(fin.getMonth()+1); }
        const fmt = d => d.toISOString().replace(/[-:]/g,'').replace(/\.\d{3}/,'');
        try {
          const calUrl = `https://p54-caldav.icloud.com/${process.env.MUJER_ICLOUD_CALID || ''}`;
          // Si no tenemos el calID todavía, avisar
          if (!process.env.MUJER_ICLOUD_CALID) return 'Agenda de Tami: pendiente de configuración inicial. Usá /test-icloud-tami para configurar.';
          const r = await axios({
            method: 'REPORT', url: calUrl,
            auth: { username: user, password: pass },
            headers: { 'Content-Type': 'application/xml', 'Depth': '1' },
            data: `<?xml version="1.0"?><c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${fmt(inicio)}" end="${fmt(fin)}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`,
            timeout: 10000, validateStatus: () => true
          });
          if (r.status !== 207) return `Sin eventos en ese período.`;
          const matches = String(r.data).match(/SUMMARY:([^\r\n]+)/g) || [];
          const starts = String(r.data).match(/DTSTART[^:]*:([^\r\n]+)/g) || [];
          if (!matches.length) return `No tenés eventos en ese período.`;
          return matches.map((m, i) => {
            const titulo = m.replace('SUMMARY:', '');
            const fechaRaw = starts[i]?.replace(/DTSTART[^:]*:/, '') || '';
            const y = fechaRaw.slice(0,4), mo = fechaRaw.slice(4,6), d = fechaRaw.slice(6,8);
            const h = fechaRaw.slice(9,11), min = fechaRaw.slice(11,13);
            return `📅 ${d}/${mo} ${h}:${min} — ${titulo}`;
          }).join('\n');
        } catch(e) { return `No pude leer la agenda: ${e.message}`; }
      }
      default:
        return `Función no disponible.`;
    }
  } catch (err) {
    console.error(`Error tool Tami ${nombre}:`, err.message);
    return `Error: ${err.message}`;
  }
}

async function procesarMensajeTami(numero, textoUsuario) {
  const ahora = new Date();
  const optsDate = { timeZone: 'America/Montevideo', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' };
  const horaUY = ahora.toLocaleString('es-UY', optsDate);
  const dias = ['domingo','lunes','martes','miércoles','jueves','viernes','sábado'];
  let calendarioSemana = '';
  for (let i = 0; i <= 7; i++) {
    const d = new Date(ahora);
    d.setTime(d.getTime() + (-3 * 60 * 60 * 1000 - ahora.getTimezoneOffset() * 60 * 1000) + i * 24 * 60 * 60 * 1000);
    const nombreDia = dias[d.getUTCDay()];
    const fecha = `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}-${String(d.getUTCDate()).padStart(2,'0')}`;
    const label = i === 0 ? 'HOY' : i === 1 ? 'MAÑANA' : `próximo ${nombreDia}`;
    calendarioSemana += `${label} = ${fecha} (${nombreDia} ${d.getUTCDate()}/${d.getUTCMonth()+1})\n`;
  }

  agregarMensaje(numero, 'user', textoUsuario);
  const historial = getHistorial(numero);
  let mensajes = [...historial];
  let respuestaFinal = '';

  for (let i = 0; i < 5; i++) {
    const res = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 1024,
      system: SYSTEM_PROMPT_TAMI + `\n\nFECHA Y HORA ACTUAL: ${horaUY}\n\nCALENDARIO DE REFERENCIA:\n${calendarioSemana}\nUsá SIEMPRE estas fechas exactas para agendar.`,
      tools: TOOLS_TAMI,
      messages: mensajes
    });

    if (res.stop_reason === 'end_turn') {
      respuestaFinal = res.content.filter(b => b.type === 'text').map(b => b.text).join('');
      break;
    }
    if (res.stop_reason === 'tool_use') {
      const toolUses = res.content.filter(b => b.type === 'tool_use');
      mensajes.push({ role: 'assistant', content: res.content });
      const toolResults = await Promise.all(
        toolUses.map(async tu => ({
          type: 'tool_result',
          tool_use_id: tu.id,
          content: await ejecutarToolTami(tu.name, tu.input)
        }))
      );
      mensajes.push({ role: 'user', content: toolResults });
      continue;
    }
    respuestaFinal = res.content.filter(b => b.type === 'text').map(b => b.text).join('') || '✅ Listo.';
    break;
  }

  if (!respuestaFinal) respuestaFinal = 'Procesé tu solicitud.';
  agregarMensaje(numero, 'assistant', respuestaFinal);
  return respuestaFinal;
}

// ─── EJECUCIÓN DE TOOLS ──────────────────────────────────────────────────────
async function ejecutarTool(nombre, input) {
  console.log(`🔧 Tool: ${nombre}`, input);

  try {
    switch (nombre) {

      case 'consultar_improlux': {
        const endpoints = {
          resumen: '/api/resumen',
          cuentas: '/api/cuentas',
          transacciones: '/api/transacciones',
          cheques: '/api/cheques',
          inversores: '/api/inversores',
          tc: '/api/tc'
        };
        const url = `${process.env.IMPROLUX_URL}${endpoints[input.tipo]}`;
        const params = input.limite ? { limite: input.limite } : {};
        const res = await axios.get(url, { params, timeout: 8000 });
        return JSON.stringify(res.data);
      }

      case 'registrar_improlux': {
        const url = `${process.env.IMPROLUX_URL}/webhook-interno`;
        const res = await axios.post(url, { Body: input.texto, From: 'agente' }, { timeout: 8000 });
        return JSON.stringify(res.data);
      }

      case 'casafin': {
        const casafinUrl = process.env.CASAFIN_URL;
        if (!casafinUrl) return '❌ CASAFIN_URL no configurada en Railway.';
        const params = new URLSearchParams();
        params.append('Body', input.texto);
        params.append('From', 'whatsapp:+598099919570');
        const res = await axios.post(`${casafinUrl}/webhook`, params.toString(), {
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          timeout: 15000
        });
        return typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
      }

      case 'consultar_igu': {
        const endpoints = {
          actual: '/api/indice/actual',
          historico: '/api/indice/historico',
          categorias: '/api/categorias',
          auditoria: `/admin/status?secret=${process.env.IGU_SECRET}`
        };
        const url = `${process.env.IGU_URL}${endpoints[input.tipo]}`;
        const res = await axios.get(url, {
          auth: { username: process.env.IGU_USER, password: process.env.IGU_PASS },
          timeout: 8000
        });
        return JSON.stringify(res.data);
      }

      case 'consultar_ganadero': {
        const campo = input.campo || 'angus_del_este';
        const endpoints = {
          resumen: '/api/resumen',
          animales: '/api/animales',
          ecografias: '/api/ecografias',
          pesadas: '/api/pesadas',
          servicios: '/api/servicios',
          sanidad: '/api/sanidad',
          alertas: '/api/alertas',
          campos: '/api/campos',
          costos: '/api/costos'
        };
        const url = `${process.env.GANADERO_URL}${endpoints[input.tipo]}`;
        const params = { campo };
        if (input.categoria) params.categoria = input.categoria;
        if (input.estado) params.estado = input.estado;
        if (input.limite) params.limite = input.limite;
        const res = await axios.get(url, { params, timeout: 8000 });
        return JSON.stringify(res.data);
      }

      case 'registrar_ganadero': {
        const url = `${process.env.GANADERO_URL}/webhook-interno`;
        const campo = input.campo || 'angus_del_este';
        const res = await axios.post(url, { Body: input.texto, From: 'agente', campo }, { timeout: 8000 });
        return JSON.stringify(res.data);
      }

      case 'buscar_clima': {
        const dias = Math.min(input.dias || 3, 5);
        // Geocodificar el lugar
        const geo = await axios.get(
          `https://api.openweathermap.org/geo/1.0/direct?q=${encodeURIComponent(input.lugar)}&limit=1&appid=${process.env.OPENWEATHER_KEY}`,
          { timeout: 8000 }
        );
        if (!geo.data || geo.data.length === 0) return `No encontré el lugar: ${input.lugar}`;
        const { lat, lon, name, country } = geo.data[0];
        const [actual, forecast] = await Promise.all([
          axios.get(`https://api.openweathermap.org/data/2.5/weather?lat=${lat}&lon=${lon}&appid=${process.env.OPENWEATHER_KEY}&units=metric&lang=es`, { timeout: 8000 }),
          axios.get(`https://api.openweathermap.org/data/2.5/forecast?lat=${lat}&lon=${lon}&appid=${process.env.OPENWEATHER_KEY}&units=metric&lang=es&cnt=${dias * 8}`, { timeout: 8000 })
        ]);
        const c = actual.data;
        let respuesta = `🌤️ *${name}, ${country}*\n`;
        respuesta += `Ahora: ${c.main.temp.toFixed(1)}°C, ${c.weather[0].description}, viento ${c.wind.speed}m/s\n\n`;
        // Agrupar forecast por día
        const porDia = {};
        forecast.data.list.forEach(f => {
          const dia = f.dt_txt.slice(0, 10);
          if (!porDia[dia]) porDia[dia] = [];
          porDia[dia].push(f);
        });
        Object.entries(porDia).slice(0, dias).forEach(([dia, items]) => {
          const temps = items.map(i => i.main.temp);
          const lluvia = items.reduce((a, i) => a + (i.rain?.['3h'] || 0), 0).toFixed(1);
          respuesta += `📅 ${dia}: max ${Math.max(...temps).toFixed(1)}°C / min ${Math.min(...temps).toFixed(1)}°C, lluvia ${lluvia}mm\n`;
        });
        return respuesta;
      }

      case 'buscar_web': {
        const res = await axios.get(
          `https://api.search.brave.com/res/v1/web/search`,
          {
            params: { q: input.query, count: 5, lang: 'es' },
            headers: { 'Accept': 'application/json', 'X-Subscription-Token': process.env.BRAVE_API_KEY },
            timeout: 8000
          }
        );
        const resultados = res.data.web?.results?.slice(0, 3)
          .map(r => `• ${r.title}: ${r.description}`)
          .join('\n') || 'Sin resultados';
        return resultados;
      }

      case 'consultar_videla': {
        const endpoints = {
          resumen: '/api/resumen',
          transacciones: '/api/transacciones',
          mag: '/api/mag',
          cuentas: '/api/cuentas',
          cheques: '/api/cheques'
        };
        const url = `${process.env.VIDELA_URL}${endpoints[input.tipo]}`;
        const params = input.limite ? { limite: input.limite } : {};
        const res = await axios.get(url, { params, timeout: 8000 });
        return JSON.stringify(res.data);
      }

      case 'registrar_videla': {
        const url = `${process.env.VIDELA_URL}/webhook-interno`;
        const res = await axios.post(url, { Body: input.texto, From: 'agente' }, { timeout: 8000 });
        return JSON.stringify(res.data);
      }


      case 'buscar_archivo': {
        const drive = google.drive({ version: 'v3', auth: oauth2Client });
        let q = `name contains '${input.query}' or fullText contains '${input.query}'`;
        if (input.tipo === 'pdf') q += ` and mimeType='application/pdf'`;
        else if (input.tipo === 'doc') q += ` and mimeType='application/vnd.google-apps.document'`;
        else if (input.tipo === 'sheet') q += ` and mimeType='application/vnd.google-apps.spreadsheet'`;
        q += ` and trashed=false`;
        const res = await drive.files.list({
          q,
          pageSize: 8,
          fields: 'files(id, name, mimeType, modifiedTime, webViewLink)'
        });
        const files = res.data.files;
        if (!files || files.length === 0) return `No encontré archivos con "${input.query}".`;
        return files.map(f => {
          const fecha = new Date(f.modifiedTime).toLocaleDateString('es-UY');
          return `📄 ${f.name}\n   ID: ${f.id}\n   Modificado: ${fecha}\n   🔗 ${f.webViewLink}`;
        }).join('\n\n');
      }

      case 'leer_archivo': {
        const drive = google.drive({ version: 'v3', auth: oauth2Client });
        // Obtener metadata para saber el tipo
        const meta = await drive.files.get({ fileId: input.file_id, fields: 'mimeType, name' });
        const mime = meta.data.mimeType;

        let contenido = '';
        if (mime === 'application/vnd.google-apps.document') {
          // Google Doc → exportar como texto
          const res = await drive.files.export({ fileId: input.file_id, mimeType: 'text/plain' }, { responseType: 'text' });
          contenido = res.data.slice(0, 3000);
        } else if (mime === 'application/vnd.google-apps.spreadsheet') {
          // Google Sheet → exportar como CSV
          const res = await drive.files.export({ fileId: input.file_id, mimeType: 'text/csv' }, { responseType: 'text' });
          contenido = res.data.slice(0, 2000);
        } else if (mime === 'application/pdf') {
          contenido = `Es un PDF — puedo mostrarte el link para abrirlo pero no puedo leer el contenido directamente.`;
        } else {
          const res = await drive.files.get({ fileId: input.file_id, alt: 'media' }, { responseType: 'text' });
          contenido = String(res.data).slice(0, 3000);
        }
        return `📄 *${meta.data.name}*\n\n${contenido}`;
      }

      case 'buscar_contacto': {
        const people = google.people({ version: 'v1', auth: oauth2Client });
        const res = await people.people.searchContacts({
          query: input.nombre,
          readMask: 'names,emailAddresses,phoneNumbers',
          pageSize: 5
        });
        const contactos = res.data.results;
        if (!contactos || contactos.length === 0) return `No encontré ningún contacto con "${input.nombre}".`;
        return contactos.map(c => {
          const p = c.person;
          const nombre = p.names?.[0]?.displayName || 'Sin nombre';
          const mail = p.emailAddresses?.map(e => e.value).join(', ') || 'Sin mail';
          const tel = p.phoneNumbers?.map(t => t.value).join(', ') || 'Sin teléfono';
          return `👤 ${nombre}\n📧 ${mail}\n📱 ${tel}`;
        }).join('\n\n');
      }

      case 'leer_mails': {
        const gmail = google.gmail({ version: 'v1', auth: oauth2Client });
        let q = '';
        if (input.tipo === 'no_leidos') q = 'is:unread';
        else if (input.tipo === 'buscar') q = input.query || '';
        const limite = input.limite || 5;
        const list = await gmail.users.messages.list({ userId: 'me', q, maxResults: limite });
        if (!list.data.messages || list.data.messages.length === 0) return 'No hay mails que coincidan.';
        const mails = await Promise.all(list.data.messages.slice(0, limite).map(async m => {
          const msg = await gmail.users.messages.get({ userId: 'me', id: m.id, format: 'metadata', metadataHeaders: ['From', 'Subject', 'Date'] });
          const headers = msg.data.payload.headers;
          const get = name => headers.find(h => h.name === name)?.value || '';
          return `📧 ID:${m.id}\nDe: ${get('From')}\nAsunto: ${get('Subject')}\nFecha: ${get('Date')}`;
        }));
        return mails.join('\n\n');
      }

      case 'enviar_mail': {
        const gmail = google.gmail({ version: 'v1', auth: oauth2Client });
        const cc = input.cc ? `Cc: ${input.cc}\n` : '';
        const raw = Buffer.from(
          `To: ${input.para}\n${cc}Subject: ${input.asunto}\nContent-Type: text/plain; charset=utf-8\n\n${input.cuerpo}`
        ).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        await gmail.users.messages.send({ userId: 'me', requestBody: { raw } });
        return `✅ Mail enviado a ${input.para} — "${input.asunto}"`;
      }

      case 'responder_mail': {
        const gmail = google.gmail({ version: 'v1', auth: oauth2Client });
        const original = await gmail.users.messages.get({ userId: 'me', id: input.mail_id, format: 'metadata', metadataHeaders: ['From', 'Subject', 'Message-ID'] });
        const headers = original.data.payload.headers;
        const get = name => headers.find(h => h.name === name)?.value || '';
        const raw = Buffer.from(
          `To: ${get('From')}\nSubject: Re: ${get('Subject')}\nIn-Reply-To: ${get('Message-ID')}\nReferences: ${get('Message-ID')}\nContent-Type: text/plain; charset=utf-8\n\n${input.cuerpo}`
        ).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        await gmail.users.messages.send({ userId: 'me', requestBody: { raw, threadId: original.data.threadId } });
        return `✅ Respuesta enviada`;
      }

      case 'ver_agenda': {
        const calendar = google.calendar({ version: 'v3', auth: oauth2Client });
        const ahora = new Date();
        let inicio, fin;
        if (input.periodo === 'hoy') {
          inicio = new Date(ahora); inicio.setHours(0, 0, 0, 0);
          fin = new Date(ahora); fin.setHours(23, 59, 59, 999);
        } else if (input.periodo === 'manana') {
          inicio = new Date(ahora); inicio.setDate(inicio.getDate() + 1); inicio.setHours(0, 0, 0, 0);
          fin = new Date(inicio); fin.setHours(23, 59, 59, 999);
        } else if (input.periodo === 'semana') {
          inicio = new Date(ahora);
          fin = new Date(ahora); fin.setDate(fin.getDate() + 7);
        } else {
          inicio = new Date(ahora);
          fin = new Date(ahora); fin.setMonth(fin.getMonth() + 1);
        }
        const res = await calendar.events.list({
          calendarId: 'primary', timeMin: inicio.toISOString(), timeMax: fin.toISOString(),
          singleEvents: true, orderBy: 'startTime', maxResults: 10
        });
        const eventos = res.data.items;
        if (!eventos || eventos.length === 0) return 'No tenés eventos en ese período.';
        return eventos.map(e => {
          const start = e.start.dateTime || e.start.date;
          const fecha = new Date(start).toLocaleString('es-UY', { timeZone: 'America/Montevideo', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
          return `📅 ${fecha} — ${e.summary}${e.location ? ` (${e.location})` : ''}`;
        }).join('\n');
      }

      case 'crear_evento': {
        const horaFin = input.hora_fin || (() => {
          const [h, m] = input.hora_inicio.split(':');
          return `${String(parseInt(h) + 1).padStart(2, '0')}:${m}`;
        })();

        // Fechas múltiples
        if (input.fechas_multiples && input.fechas_multiples.length > 0) {
          let creados = 0;
          const errores = [];
          for (const fecha of input.fechas_multiples) {
            try {
              await crearEventoiCloud(input.titulo, fecha, input.hora_inicio, horaFin, input.descripcion, input.lugar);
              creados++;
            } catch (e) {
              console.error(`Error evento iCloud ${fecha}:`, e.message);
              errores.push(fecha);
            }
          }
          if (creados === 0) return `❌ No se pudieron crear los eventos en iCloud: ${errores.join(', ')}`;
          return `✅ ${creados} eventos creados en iCloud: "${input.titulo}" — ${input.hora_inicio} a ${horaFin}. Ya están en tu iPhone.${errores.length > 0 ? ` (${errores.length} fallaron)` : ''}`;
        }

        // Evento único
        try {
          await crearEventoiCloud(input.titulo, input.fecha, input.hora_inicio, horaFin, input.descripcion, input.lugar);
          return `✅ "${input.titulo}" agendado el ${input.fecha} a las ${input.hora_inicio}. Ya está en tu iPhone.`;
        } catch (err) {
          console.error(`❌ Error iCloud: ${err.message}`);
          return `❌ No pude agendar en iCloud: ${err.message}`;
        }
      }

      case 'crear_recordatorio': {
        const numero = process.env.NUMERO_ADMIN;
        if (!numero) return 'No hay número admin configurado.';
        agregarRecordatorio(numero, input.texto, input.fecha_hora);
        const fechaLegible = new Date(input.fecha_hora).toLocaleString('es-UY', { timeZone: 'America/Montevideo', weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
        return `Recordatorio agendado para ${fechaLegible}: ${input.texto}`;
      }

      case 'guardar_nota': {
        const info = db.prepare('INSERT INTO notas (contenido, categoria, recordar_en) VALUES (?, ?, ?)').run(
          input.contenido,
          (input.categoria || 'GENERAL').toUpperCase(),
          input.recordar_en || null
        );
        return `Nota guardada [${(input.categoria || 'GENERAL').toUpperCase()}]: ${input.contenido}`;
      }

      case 'listar_notas': {
        let query = 'SELECT * FROM notas WHERE completada = 0';
        const params = [];
        if (input.categoria) { query += ' AND categoria = ?'; params.push(input.categoria.toUpperCase()); }
        query += ' ORDER BY creada DESC';
        if (input.limite) { query += ' LIMIT ?'; params.push(input.limite); }
        const notas = db.prepare(query).all(...params);
        if (!notas.length) return 'No hay notas guardadas.';
        return notas.map(n => `[${n.categoria}] ${n.contenido}`).join('\n');
      }

      case 'send_whatsapp': {
        // Normalizar número argentino — agregar 9 para móviles
        let numero = input.numero.replace(/\s/g, '');
        if (numero.startsWith('+54') && !numero.startsWith('+549')) {
          numero = '+549' + numero.slice(3);
        }
        await twilioClient.messages.create({
          from: process.env.TWILIO_FROM,
          to: `whatsapp:${numero}`,
          body: input.mensaje
        });
        return `Mensaje enviado a ${numero}`;
      }

      default:
        return `Tool ${nombre} no implementada aún.`;
    }
  } catch (err) {
    console.error(`Error en tool ${nombre}:`, err.message);
    return `Error al ejecutar ${nombre}: ${err.message}`;
  }
}

// ─── TRANSCRIPCIÓN DE AUDIO (WHISPER) ────────────────────────────────────────
async function transcribirAudio(mediaUrl) {
  try {
    const audioRes = await axios.get(mediaUrl, {
      responseType: 'arraybuffer',
      auth: { username: process.env.TWILIO_ACCOUNT_SID, password: process.env.TWILIO_AUTH_TOKEN }
    });

    const form = new FormData();
    form.append('file', Buffer.from(audioRes.data), { filename: 'audio.ogg', contentType: 'audio/ogg' });
    form.append('model', 'whisper-1');
    form.append('language', 'es');

    const res = await axios.post('https://api.openai.com/v1/audio/transcriptions', form, {
      headers: { ...form.getHeaders(), Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
      timeout: 30000
    });

    return res.data.text;
  } catch (err) {
    console.error('Error Whisper:', err.message);
    return null;
  }
}

// ─── ANÁLISIS DE IMAGEN (VISIÓN) ─────────────────────────────────────────────
async function analizarImagen(mediaUrl) {
  try {
    const imgRes = await axios.get(mediaUrl, {
      responseType: 'arraybuffer',
      auth: { username: process.env.TWILIO_ACCOUNT_SID, password: process.env.TWILIO_AUTH_TOKEN }
    });
    const base64 = Buffer.from(imgRes.data).toString('base64');
    const contentType = imgRes.headers['content-type'] || 'image/jpeg';

    const res = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 500,
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: contentType, data: base64 } },
          { type: 'text', text: 'Analizá esta imagen. Si es un ticket o recibo, extraé: comercio, monto total, fecha, ítems principales. Si es otra cosa, describí qué ves brevemente. Respondé en español, conciso.' }
        ]
      }]
    });

    return res.content[0].text;
  } catch (err) {
    console.error('Error visión:', err.message);
    return null;
  }
}

// ─── ORQUESTADOR PRINCIPAL ────────────────────────────────────────────────────
async function procesarMensaje(numero, textoUsuario) {
  // Hora actual y calendario semanal en Uruguay
  const ahora = new Date();
  const optsDate = { timeZone: 'America/Montevideo', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' };
  const horaUY = ahora.toLocaleString('es-UY', optsDate);

  // Calcular los próximos 7 días
  const dias = ['domingo','lunes','martes','miércoles','jueves','viernes','sábado'];
  let calendarioSemana = '';
  for (let i = 0; i <= 7; i++) {
    const d = new Date(ahora);
    // Ajustar a zona Uruguay
    d.setTime(d.getTime() + (-3 * 60 * 60 * 1000 - ahora.getTimezoneOffset() * 60 * 1000) + i * 24 * 60 * 60 * 1000);
    const nombreDia = dias[d.getUTCDay()];
    const fecha = `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}-${String(d.getUTCDate()).padStart(2,'0')}`;
    const label = i === 0 ? 'HOY' : i === 1 ? 'MAÑANA' : `próximo ${nombreDia}`;
    calendarioSemana += `${label} = ${fecha} (${nombreDia} ${d.getUTCDate()}/${d.getUTCMonth()+1})\n`;
  }

  agregarMensaje(numero, 'user', textoUsuario);

  const historial = getHistorial(numero);

  let respuestaFinal = '';
  let mensajes = [...historial];

  // Loop de tool use (hasta 5 iteraciones)
  for (let i = 0; i < 5; i++) {
    const res = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 1024,
      system: SYSTEM_PROMPT + `\n\nFECHA Y HORA ACTUAL EN URUGUAY: ${horaUY}\n\nCALENDARIO DE REFERENCIA (usá estas fechas exactas para eventos):\n${calendarioSemana}\nCuando agendés eventos usá SIEMPRE el formato YYYY-MM-DD HH:MM en hora Uruguay (UTC-3). Nunca inventes fechas — usá el calendario de referencia de arriba.`,
      tools,
      messages: mensajes
    });

    if (res.stop_reason === 'end_turn') {
      respuestaFinal = res.content.filter(b => b.type === 'text').map(b => b.text).join('');
      break;
    }

    if (res.stop_reason === 'tool_use') {
      const toolUses = res.content.filter(b => b.type === 'tool_use');

      // Agregar respuesta del asistente con tool_use
      mensajes.push({ role: 'assistant', content: res.content });

      // Ejecutar todas las tools en paralelo
      const toolResults = await Promise.all(
        toolUses.map(async tu => ({
          type: 'tool_result',
          tool_use_id: tu.id,
          content: await ejecutarTool(tu.name, tu.input)
        }))
      );

      mensajes.push({ role: 'user', content: toolResults });
      continue;
    }

    // Fallback
    respuestaFinal = res.content.filter(b => b.type === 'text').map(b => b.text).join('') || '✅ Listo.';
    break;
  }

  if (!respuestaFinal) respuestaFinal = 'Procesé tu solicitud.';

  agregarMensaje(numero, 'assistant', respuestaFinal);
  return respuestaFinal;
}

// ─── ICLOUD CALDAV ───────────────────────────────────────────────────────────
async function crearEventoiCloud(titulo, fecha, horaInicio, horaFin, descripcion, lugar, icloudUser, icloudPass) {
  const user = icloudUser || process.env.ICLOUD_USER;
  const pass = icloudPass || process.env.ICLOUD_PASS;

  if (!user || !pass) throw new Error('ICLOUD_USER o ICLOUD_PASS no configurados');

  // Paso 1: descubrir URL del calendario principal del usuario
  // iCloud usa un endpoint de PROPFIND para descubrir el home del calendario
  const baseUrl = 'https://caldav.icloud.com';

  // Construir UID único para el evento
  const uid = uuidv4();

  // Convertir fecha y hora a formato iCalendar (UTC)
  // iCloud acepta mejor TZID local
  const dtstart = `${fecha.replace(/-/g, '')}T${horaInicio.replace(':', '')}00`;
  const dtend = `${fecha.replace(/-/g, '')}T${horaFin.replace(':', '')}00`;
  const dtstamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

  const vcalendar = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//JoniAgent//JoniAgent//ES
CALSCALE:GREGORIAN
BEGIN:VEVENT
UID:${uid}
DTSTAMP:${dtstamp}
DTSTART;TZID=America/Montevideo:${dtstart}
DTEND;TZID=America/Montevideo:${dtend}
SUMMARY:${titulo}
${descripcion ? `DESCRIPTION:${descripcion}` : ''}
${lugar ? `LOCATION:${lugar}` : ''}
END:VEVENT
END:VCALENDAR`.split('\n').filter(l => !l.match(/^(DESCRIPTION|LOCATION):$/)).join('\n');

  // Paso 2: descubrir el calendar-home-set via PROPFIND en el principal
  let calendarHomeUrl;

  try {
    // Paso 2a: obtener el principal URL
    const r1 = await axios({
      method: 'PROPFIND',
      url: `${baseUrl}/`,
      auth: { username: user, password: pass },
      headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Depth': '0' },
      data: `<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>`,
      timeout: 10000
    });
    const principalMatch = String(r1.data).match(/<href[^>]*>([^<]+\/principal\/)<\/href>/);
    const principalPath = principalMatch ? principalMatch[1] : null;

    if (principalPath) {
      // Paso 2b: obtener calendar-home-set desde el principal
      const r2 = await axios({
        method: 'PROPFIND',
        url: `${baseUrl}${principalPath}`,
        auth: { username: user, password: pass },
        headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Depth': '0' },
        data: `<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-home-set/></d:prop></d:propfind>`,
        timeout: 10000
      });
      const homeMatch = String(r2.data).match(/<href[^>]*>([^<]+\/calendars\/)<\/href>/);
      if (homeMatch) {
        calendarHomeUrl = homeMatch[1].startsWith('http') ? homeMatch[1] : `${baseUrl}${homeMatch[1]}`;
      }
    }

    if (!calendarHomeUrl) {
      // Fallback con ID numérico extraído del principal
      const idMatch = principalPath?.match(/\/(\d+)\//);
      if (idMatch) {
        calendarHomeUrl = `${baseUrl}/${idMatch[1]}/calendars/`;
      }
    }
  } catch (e) {
    console.log(`ℹ️ PROPFIND discovery falló: ${e.message}`);
  }

  // Último fallback
  if (!calendarHomeUrl) {
    const username = user.includes('@') ? user.split('@')[0] : user;
    calendarHomeUrl = `${baseUrl}/${username}/calendars/`;
  }

  // Paso 3: listar calendarios para encontrar el URL correcto del calendario principal
  // iCloud redirige a un servidor específico (ej: p54-caldav.icloud.com)
  // Necesitamos usar ese servidor, no caldav.icloud.com
  const serverBase = calendarHomeUrl.replace(/\/\d+\/calendars\/.*/, '');

  // Usar el calendario "Blended" que es el que acepta escritura
  // Descubierto via /test-icloud: /1162805683/calendars/35357308-4779-46F7-B0B3-80B85C106A19/
  const calendarUrl = `${serverBase}/1162805683/calendars/35357308-4779-46F7-B0B3-80B85C106A19/`;

  // Paso 4: crear el evento via PUT en el calendario
  const eventUrl = `${calendarUrl}${uid}.ics`;
  console.log(`📅 Creando evento iCloud en: ${eventUrl}`);

  const response = await axios({
    method: 'PUT',
    url: eventUrl,
    auth: { username: user, password: pass },
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'If-None-Match': '*'
    },
    data: vcalendar,
    timeout: 15000
  });

  console.log(`✅ Evento iCloud creado: ${response.status}`);
  return { uid, url: eventUrl };
}

// ─── GOOGLE OAUTH2 ───────────────────────────────────────────────────────────
const { google } = require('googleapis');

const oauth2Client = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  'https://joniagent-production.up.railway.app/auth/callback'
);

// Crear tabla para tokens si no existe
db.exec(`
  CREATE TABLE IF NOT EXISTS tokens (
    id TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    updated_at TEXT DEFAULT (datetime('now'))
  );
`);

// Cargar token guardado al arrancar
function cargarToken() {
  const row = db.prepare('SELECT data FROM tokens WHERE id = ?').get('google');
  if (row) {
    const tokens = JSON.parse(row.data);
    oauth2Client.setCredentials(tokens);
    console.log('🔑 Token de Google cargado desde DB');
    return true;
  }
  return false;
}

function guardarToken(tokens) {
  db.prepare('INSERT OR REPLACE INTO tokens (id, data, updated_at) VALUES (?, ?, datetime(\'now\'))').run('google', JSON.stringify(tokens));
  oauth2Client.setCredentials(tokens);
  console.log('💾 Token de Google guardado');
}

cargarToken();

// Auto-refresh del token
oauth2Client.on('tokens', (tokens) => {
  if (tokens.refresh_token || tokens.access_token) {
    const current = db.prepare('SELECT data FROM tokens WHERE id = ?').get('google');
    if (current) {
      const merged = { ...JSON.parse(current.data), ...tokens };
      guardarToken(merged);
    }
  }
});

// ─── RUTAS DE AUTENTICACIÓN ──────────────────────────────────────────────────
app.get('/auth/google', (req, res) => {
  const url = oauth2Client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: [
      'https://www.googleapis.com/auth/gmail.modify',
      'https://www.googleapis.com/auth/calendar',
      'https://www.googleapis.com/auth/contacts.readonly',
      'https://www.googleapis.com/auth/drive.readonly'
    ]
  });
  res.redirect(url);
});

app.get('/auth/callback', async (req, res) => {
  const { code } = req.query;
  if (!code) return res.send('Error: no se recibió código de autorización');
  try {
    const { tokens } = await oauth2Client.getToken(code);
    guardarToken(tokens);
    res.send(`
      <h2>✅ ¡Autorización exitosa!</h2>
      <p>El agente Joni ya tiene acceso a Gmail y Google Calendar.</p>
      <p>Podés cerrar esta ventana.</p>
    `);
  } catch (err) {
    console.error('Error OAuth:', err);
    res.send(`Error al obtener token: ${err.message}`);
  }
});


function agregarRecordatorio(numero, texto, fechaHora) {
  db.prepare('INSERT INTO recordatorios (numero, texto, fecha_hora) VALUES (?, ?, ?)').run(numero, texto, fechaHora);
  console.log(`⏰ Recordatorio agendado: ${texto} para ${fechaHora}`);
}

// ─── VERIFICAR TOKEN GOOGLE AL ARRANCAR ──────────────────────────────────────
async function verificarTokenGoogle() {
  try {
    const creds = oauth2Client.credentials;
    if (!creds || !creds.access_token) {
      console.log('⚠️ Sin token Google — necesita autorización en /auth/google');
      return;
    }
    // Intentar una llamada simple para verificar
    const cal = google.calendar({ version: 'v3', auth: oauth2Client });
    await cal.calendarList.list({ maxResults: 1 });
    console.log('✅ Token Google válido');
  } catch (e) {
    if (e.message?.includes('invalid_grant') || e.message?.includes('Token has been expired')) {
      console.log('⚠️ Token Google expirado — necesita re-autorización en /auth/google');
    } else {
      console.log(`⚠️ Error verificando token Google: ${e.message}`);
    }
  }
}
setTimeout(verificarTokenGoogle, 3000); // Verificar 3s después de arrancar

// Chequea recordatorios cada minuto
cron.schedule('* * * * *', async () => {
  const ahora = new Date().toISOString().slice(0, 16); // YYYY-MM-DDTHH:MM
  const pendientes = db.prepare(`SELECT * FROM recordatorios WHERE enviado = 0 AND fecha_hora <= ?`).all(ahora);
  for (const r of pendientes) {
    try {
      await enviarWhatsApp(r.numero, `⏰ *Recordatorio:* ${r.texto}`);
      db.prepare('UPDATE recordatorios SET enviado = 1 WHERE id = ?').run(r.id);
    } catch (e) {
      console.error('Error enviando recordatorio:', e.message);
    }
  }
}, { timezone: 'America/Montevideo' });

// ─── RESUMEN MATUTINO 7AM ────────────────────────────────────────────────────
cron.schedule('0 6 * * *', async () => {
  const numero = process.env.NUMERO_ADMIN;
  if (!numero) return;
  console.log('🌅 Generando resumen matutino...');
  try {
    const resumen = await generarResumenMatutino();
    await enviarWhatsApp(numero, resumen);
  } catch (e) {
    console.error('Error resumen matutino:', e.message);
  }
}, { timezone: 'America/Montevideo' });

async function generarResumenMatutino() {
  const hoy = new Date().toLocaleDateString('es-UY', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'America/Montevideo' });
  let partes = [`🌅 *Buenos días Joni!* — ${hoy}\n`];

  // Clima de los 3 campos usando OpenWeatherMap
  const campos = [
    { nombre: 'La Posta', lat: -35.62, lon: -58.79 },
    { nombre: 'Gorchs', lat: -35.77, lon: -58.50 },
    { nombre: 'Los Talas', lat: -34.90, lon: -54.95 }
  ];

  partes.push('🌤️ *Clima en los campos:*');
  for (const campo of campos) {
    try {
      const [actual, forecast] = await Promise.all([
        axios.get(`https://api.openweathermap.org/data/2.5/weather?lat=${campo.lat}&lon=${campo.lon}&appid=${process.env.OPENWEATHER_KEY}&units=metric&lang=es`, { timeout: 8000 }),
        axios.get(`https://api.openweathermap.org/data/2.5/forecast?lat=${campo.lat}&lon=${campo.lon}&appid=${process.env.OPENWEATHER_KEY}&units=metric&lang=es&cnt=8`, { timeout: 8000 })
      ]);
      const c = actual.data;
      const temps = forecast.data.list.map(f => f.main.temp);
      const lluvia = forecast.data.list.reduce((a, f) => a + (f.rain?.['3h'] || 0), 0).toFixed(1);
      const max = Math.max(...temps).toFixed(1);
      const min = Math.min(...temps).toFixed(1);
      partes.push(`  📍 *${campo.nombre}:* ${c.main.temp.toFixed(1)}°C, max ${max}° / min ${min}°, lluvia ${lluvia}mm, ${c.weather[0].description}`);
    } catch (e) {
      partes.push(`  📍 *${campo.nombre}:* no disponible`);
    }
  }
  partes.push('');

  // IGU — solo los martes
  const diaSemana = new Date().getDay(); // 0=dom, 1=lun, 2=mar
  if (diaSemana === 2) {
    try {
      const igu = await axios.get(`${process.env.IGU_URL}/api/indice/actual`, {
        auth: { username: process.env.IGU_USER, password: process.env.IGU_PASS },
        timeout: 5000
      });
      const d = igu.data;
      const valor = d.igu_general || d.valor || d.igu || d.indice;
      const variacion = d.variacion_diaria ? ` (${d.variacion_diaria > 0 ? '+' : ''}${d.variacion_diaria.toFixed(2)}% día)` : '';
      if (valor) partes.push(`📊 *IGU:* ${parseFloat(valor).toFixed(4)}${variacion}\n`);
    } catch (e) { }
  }

  // Agenda del día
  try {
    const { google } = require('googleapis');
    const calendar = google.calendar({ version: 'v3', auth: oauth2Client });
    const inicio = new Date(); inicio.setHours(0, 0, 0, 0);
    const fin = new Date(); fin.setHours(23, 59, 59, 999);
    const res = await calendar.events.list({
      calendarId: 'primary',
      timeMin: inicio.toISOString(),
      timeMax: fin.toISOString(),
      singleEvents: true,
      orderBy: 'startTime',
      maxResults: 10,
      timeZone: 'America/Montevideo'
    });
    const eventos = res.data.items;
    if (eventos && eventos.length > 0) {
      partes.push(`📅 *Agenda de hoy:*`);
      eventos.forEach(e => {
        const start = e.start.dateTime || e.start.date;
        const hora = e.start.dateTime
          ? new Date(start).toLocaleTimeString('es-UY', { timeZone: 'America/Montevideo', hour: '2-digit', minute: '2-digit' })
          : 'Todo el día';
        partes.push(`  • ${hora} — ${e.summary}`);
      });
      partes.push('');
    } else {
      partes.push(`📅 *Agenda:* Sin eventos hoy\n`);
    }
  } catch (e) { }

  // Nacimientos del día en cada campo
  try {
    const hoyStr = new Date().toISOString().slice(0, 10);
    for (const campo of ['la_posta', 'angus_del_este']) {
      const res = await axios.get(`${process.env.GANADERO_URL}/api/animales`, {
        params: { campo, fecha_nacimiento: hoyStr },
        timeout: 5000
      });
      const animales = res.data?.animales || res.data || [];
      const nacimientos = Array.isArray(animales) ? animales.filter(a => a.fecha_nacimiento === hoyStr) : [];
      if (nacimientos.length > 0) {
        const nombre = campo === 'la_posta' ? 'La Posta' : 'Angus del Este';
        partes.push(`🐄 *Nacimientos hoy en ${nombre}:* ${nacimientos.length}`);
        nacimientos.forEach(a => partes.push(`  • ${a.rp || a.caravana || 'Sin ID'} — ${a.categoria || 'ternero'}`));
        partes.push('');
      }
    }
  } catch (e) { }


  const pendientes = db.prepare(`SELECT * FROM notas WHERE completada = 0 AND (categoria = 'PENDIENTE' OR categoria = 'RECORDATORIO') ORDER BY creada DESC LIMIT 3`).all();
  if (pendientes.length > 0) {
    partes.push(`📋 *Pendientes:*`);
    pendientes.forEach(n => partes.push(`  • ${n.contenido}`));
    partes.push('');
  }

  // Recordatorios del día
  const hoyStr = new Date().toISOString().slice(0, 10);
  const deHoy = db.prepare(`SELECT * FROM recordatorios WHERE enviado = 0 AND fecha_hora LIKE ?`).all(`${hoyStr}%`);
  if (deHoy.length > 0) {
    partes.push(`⏰ *Recordatorios de hoy:*`);
    deHoy.forEach(r => {
      const hora = r.fecha_hora.slice(11, 16);
      partes.push(`  • ${hora}: ${r.texto}`);
    });
    partes.push('');
  }

  partes.push(`_Buen día! 🤝_`);
  return partes.join('\n');
}

// ─── INFORME SEMANAL LUNES 7AM ────────────────────────────────────────────────
cron.schedule('0 6 * * 1', async () => {
  const numero = process.env.NUMERO_ADMIN;
  if (!numero) return;
  console.log('📊 Generando informe semanal de lunes...');
  try {
    const informe = await generarInformeLunes();
    await enviarWhatsApp(numero, informe);
  } catch (e) {
    console.error('Error informe lunes:', e.message);
  }
}, { timezone: 'America/Montevideo' });

async function generarInformeLunes() {
  let partes = [`📊 *Informe Semanal — Lunes*\n`];

  // Informe Videla — gastos e ingresos en kg carne
  try {
    const [resumen, mag] = await Promise.all([
      axios.get(`${process.env.VIDELA_URL}/api/resumen`, { timeout: 8000 }),
      axios.get(`${process.env.VIDELA_URL}/api/mag`, { timeout: 8000 })
    ]);
    const d = resumen.data;
    const valorKg = mag.data?.actual?.precio_kg || null;
    partes.push(`🐄 *Videla — Mes actual:*`);
    partes.push(`  • Egresos: ${d.egresos_mes_kg?.toFixed(2) || 0} kg / ARS ${d.egresos_mes_ars?.toFixed(0) || 0}`);
    partes.push(`  • Ingresos: ${d.ingresos_mes_kg?.toFixed(2) || 0} kg / ARS ${d.ingresos_mes_ars?.toFixed(0) || 0}`);
    const saldo = (d.ingresos_mes_kg || 0) - (d.egresos_mes_kg || 0);
    partes.push(`  • Saldo: ${saldo.toFixed(2)} kg`);
    if (d.cheques_pendientes > 0) partes.push(`  • Cheques pendientes: ${d.cheques_pendientes} (${d.monto_cheques_kg?.toFixed(2)} kg)`);
    if (valorKg) partes.push(`  💲 Valor kg carne ref: ARS ${valorKg}`);
    partes.push('');
  } catch (e) {
    partes.push(`🐄 *Videla:* no disponible\n`);
  }

  // Informe Improlux — gastos y salidas de la semana
  try {
    const [transacciones, resumen] = await Promise.all([
      axios.get(`${process.env.IMPROLUX_URL}/api/transacciones`, { params: { limite: 10 }, timeout: 8000 }),
      axios.get(`${process.env.IMPROLUX_URL}/api/resumen`, { timeout: 8000 })
    ]);
    const movs = transacciones.data || [];
    const r = resumen.data;
    partes.push(`💼 *Improlux — Mes actual:*`);
    partes.push(`  • Egresos: USD ${parseFloat(r.egresos_mes || 0).toFixed(2)}`);
    partes.push(`  • Ingresos: USD ${parseFloat(r.ingresos_mes || 0).toFixed(2)}`);
    const saldo = (r.ingresos_mes || 0) - (r.egresos_mes || 0);
    partes.push(`  • Saldo: USD ${parseFloat(saldo).toFixed(2)}`);
    if (r.cheques_pendientes > 0) partes.push(`  • Cheques pendientes: ${r.cheques_pendientes} (USD ${parseFloat(r.monto_cheques || 0).toFixed(2)})`);
    if (Array.isArray(movs) && movs.length > 0) {
      partes.push(`  Últimos movimientos:`);
      movs.slice(0, 5).forEach(m => {
        const tipo = m.egreso > 0 ? '↓' : '↑';
        const monto = m.egreso > 0 ? m.egreso : m.ingreso;
        partes.push(`  ${tipo} ${m.concepto} ${m.detalle ? `(${m.detalle})` : ''}: USD ${parseFloat(monto).toFixed(2)}`);
      });
    }
    partes.push('');
  } catch (e) {
    partes.push(`💼 *Improlux:* no disponible\n`);
  }

  // Novedades de los campos ganaderos — semana anterior
  const inicioSemana = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const finSemana = new Date().toISOString().slice(0, 10);

  for (const campo of ['la_posta', 'angus_del_este']) {
    const nombre = campo === 'la_posta' ? 'La Posta' : 'Angus del Este';
    try {
      // Pesadas de la semana con limite y filtro manual
      const [pesadasRes, sanidadRes, animalesRes] = await Promise.all([
        axios.get(`${process.env.GANADERO_URL}/api/pesadas`, { params: { campo, limite: 500 }, timeout: 5000 }),
        axios.get(`${process.env.GANADERO_URL}/api/sanidad`, { params: { campo, limite: 500 }, timeout: 5000 }),
        axios.get(`${process.env.GANADERO_URL}/api/animales`, { params: { campo, limite: 500 }, timeout: 5000 })
      ]);

      const pesadas = (pesadasRes.data || []).filter(p => p.fecha >= inicioSemana);
      const sanidad = (sanidadRes.data || []).filter(s => s.fecha >= inicioSemana);
      const nacimientos = (animalesRes.data?.animales || animalesRes.data || []).filter(a => a.fecha_nacimiento >= inicioSemana);

      if (nacimientos.length > 0 || sanidad.length > 0 || pesadas.length > 0) {
        partes.push(`🐄 *Novedades ${nombre} (${inicioSemana} al ${finSemana}):*`);
        if (nacimientos.length > 0) {
          partes.push(`  • 🍼 Nacimientos: ${nacimientos.length}`);
          nacimientos.slice(0, 3).forEach(a => partes.push(`    - ${a.rp || a.caravana || 'Sin ID'} (${a.categoria || 'ternero'})`));
        }
        if (sanidad.length > 0) {
          partes.push(`  • 💉 Tratamientos: ${sanidad.length}`);
          // Agrupar por tipo de tratamiento
          const porTipo = sanidad.reduce((acc, s) => { acc[s.producto || s.tipo || 'Otro'] = (acc[s.producto || s.tipo || 'Otro'] || 0) + 1; return acc; }, {});
          Object.entries(porTipo).slice(0, 3).forEach(([tipo, cant]) => partes.push(`    - ${tipo}: ${cant}`));
        }
        if (pesadas.length > 0) {
          partes.push(`  • ⚖️ Pesadas: ${pesadas.length} animales`);
          const promedio = pesadas.reduce((a, p) => a + (parseFloat(p.peso) || 0), 0) / pesadas.length;
          partes.push(`    - Peso promedio: ${promedio.toFixed(1)} kg`);
        }
        partes.push('');
      } else {
        partes.push(`🐄 *${nombre}:* Sin novedades esta semana\n`);
      }
    } catch (e) {
      console.error(`Error novedades ${nombre}:`, e.message);
    }
  }

  return partes.join('\n');
}

app.post('/webhook', async (req, res) => {
  res.status(200).send('OK'); // Responde rápido a Twilio

  const { From, Body, MediaUrl0, MediaContentType0, NumMedia } = req.body;
  const numero = From?.replace('whatsapp:', '');

  if (!numero) return;

  console.log(`📨 Mensaje de ${numero}: ${Body || '[media]'}`);

  // Detectar si es el número de Tami
  const mujerNumero = process.env.MUJER_NUMERO?.trim();
  const esTami = mujerNumero && numero === mujerNumero;
  console.log(`👤 Número: "${numero}" | Tami configurada: "${mujerNumero}" | esTami: ${esTami}`);

  try {
    let textoParaProcesar = Body || '';

    // Si hay audio → Whisper
    if (NumMedia > 0 && MediaContentType0?.includes('audio')) {
      console.log('🎤 Transcribiendo audio...');
      const transcripcion = await transcribirAudio(MediaUrl0);
      if (transcripcion) {
        textoParaProcesar = transcripcion;
        console.log(`📝 Transcripción: ${transcripcion}`);
      } else {
        await enviarWhatsApp(numero, '❌ No pude transcribir el audio. Mandame el mensaje en texto.');
        return;
      }
    }

    // Si hay imagen → Visión
    if (NumMedia > 0 && MediaContentType0?.includes('image')) {
      console.log('📸 Analizando imagen...');
      const descripcion = await analizarImagen(MediaUrl0);
      if (descripcion) {
        textoParaProcesar = `[IMAGEN RECIBIDA]\n${descripcion}\n\n${Body || ''}`.trim();
      }
    }

    if (!textoParaProcesar.trim()) {
      await enviarWhatsApp(numero, '¿En qué te puedo ayudar?');
      return;
    }

    // Rutear según quién escribe
    let respuesta;
    if (esTami) {
      console.log(`👩 Mensaje de Tami — usando modo simplificado`);
      respuesta = await procesarMensajeTami(numero, textoParaProcesar);
    } else {
      respuesta = await procesarMensaje(numero, textoParaProcesar);
    }

    await enviarWhatsApp(numero, respuesta);

  } catch (err) {
    console.error('Error procesando mensaje:', err);
    await enviarWhatsApp(numero, '❌ Hubo un error. Intenta de nuevo.');
  }
});

// ─── HELPER ENVÍO WHATSAPP ────────────────────────────────────────────────────
async function enviarWhatsApp(numero, mensaje) {
  // WhatsApp tiene límite de 1600 caracteres
  const chunks = [];
  for (let i = 0; i < mensaje.length; i += 1500) {
    chunks.push(mensaje.slice(i, i + 1500));
  }

  for (const chunk of chunks) {
    await twilioClient.messages.create({
      from: process.env.TWILIO_FROM,
      to: `whatsapp:${numero}`,
      body: chunk
    });
  }
}

// ─── TEST ENDPOINTS ───────────────────────────────────────────────────────────
// ─── TEST ICLOUD TAMI ────────────────────────────────────────────────────────
app.get('/test-icloud-tami', async (req, res) => {
  const user = process.env.MUJER_ICLOUD_USER;
  const pass = process.env.MUJER_ICLOUD_PASS;
  const log = [];
  if (!user || !pass) return res.send('❌ MUJER_ICLOUD_USER o MUJER_ICLOUD_PASS no están configurados');
  log.push(`✅ Credenciales presentes: ${user}`);
  try {
    const r1 = await axios({ method: 'PROPFIND', url: 'https://caldav.icloud.com/', auth: { username: user, password: pass }, headers: { 'Content-Type': 'application/xml', 'Depth': '0' }, data: `<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>`, timeout: 10000, validateStatus: () => true });
    log.push(`PROPFIND raíz → HTTP ${r1.status}`);
    if (r1.status !== 207) { log.push(`❌ ${String(r1.data).slice(0,200)}`); return res.type('text/plain').send(log.join('\n')); }
    const principalMatch = String(r1.data).match(/<href[^>]*>([^<]+\/principal\/)<\/href>/);
    const principalPath = principalMatch?.[1];
    log.push(`✅ Principal: ${principalPath}`);
    const r2 = await axios({ method: 'PROPFIND', url: `https://caldav.icloud.com${principalPath}`, auth: { username: user, password: pass }, headers: { 'Content-Type': 'application/xml', 'Depth': '0' }, data: `<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-home-set/></d:prop></d:propfind>`, timeout: 10000, validateStatus: () => true });
    const homeMatch = String(r2.data).match(/<href[^>]*>([^<]+\/calendars\/)<\/href>/);
    const homePath = homeMatch?.[1];
    log.push(`✅ Calendar home: ${homePath}`);
    if (homePath) {
      const homeUrl = homePath.startsWith('http') ? homePath : `https://caldav.icloud.com${homePath}`;
      const serverBase = homeUrl.match(/^(https?:\/\/[^/]+)/)?.[1] || 'https://caldav.icloud.com';
      const r3 = await axios({ method: 'PROPFIND', url: homeUrl, auth: { username: user, password: pass }, headers: { 'Content-Type': 'application/xml', 'Depth': '1' }, data: `<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:displayname/><d:resourcetype/></d:prop></d:propfind>`, timeout: 10000, validateStatus: () => true });
      const responses = String(r3.data).match(/<response[^>]*>[\s\S]*?<\/response>/g) || [];
      const calendarios = [];
      for (const resp of responses) {
        const hrefM = resp.match(/<href[^>]*>([^<]+)<\/href>/);
        const nameM = resp.match(/<displayname[^>]*>([^<]*)<\/displayname>/);
        if (hrefM && resp.includes('calendar') && !resp.includes('addressbook')) {
          calendarios.push({ href: hrefM[1], name: nameM?.[1] || '(sin nombre)' });
          log.push(`  📅 "${nameM?.[1] || '(sin nombre)'}" → ${hrefM[1]}`);
        }
      }
      // Probar PUT en cada calendario
      for (const cal of calendarios) {
        if (cal.href.includes('inbox') || cal.href.includes('outbox') || cal.href.includes('notification')) continue;
        const calUrl = cal.href.startsWith('http') ? cal.href : `${serverBase}${cal.href}`;
        const uid = require('crypto').randomUUID();
        const hoy = new Date().toISOString().slice(0,10).replace(/-/g,'');
        const vcal = `BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:-//JoniAgent//Test//ES\nBEGIN:VEVENT\nUID:${uid}\nDTSTAMP:${new Date().toISOString().replace(/[-:]/g,'').replace(/\.\d{3}/,'')}\nDTSTART;TZID=America/Montevideo:${hoy}T120000\nDTEND;TZID=America/Montevideo:${hoy}T130000\nSUMMARY:Test JoniAgent Tami\nEND:VEVENT\nEND:VCALENDAR`;
        const r4 = await axios({ method: 'PUT', url: `${calUrl}${uid}.ics`, auth: { username: user, password: pass }, headers: { 'Content-Type': 'text/calendar; charset=utf-8', 'If-None-Match': '*' }, data: vcal, timeout: 10000, validateStatus: () => true });
        log.push(`  PUT "${cal.name}" → HTTP ${r4.status}${r4.status >= 200 && r4.status < 300 ? ' ✅ FUNCIONA — CALENDAR_PATH: ' + cal.href : ''}`);
        if (r4.status >= 200 && r4.status < 300) break;
      }
    }
  } catch (e) { log.push(`❌ ${e.message}`); }
  res.type('text/plain').send(log.join('\n'));
});

// ─── TEST ICLOUD ──────────────────────────────────────────────────────────────
app.get('/test-icloud', async (req, res) => {
  const user = process.env.ICLOUD_USER;
  const pass = process.env.ICLOUD_PASS;
  const log = [];

  if (!user || !pass) {
    return res.send('❌ ICLOUD_USER o ICLOUD_PASS no están configurados en Railway');
  }
  log.push(`✅ Credenciales presentes: ${user}`);

  try {
    // Paso 1: PROPFIND raíz → obtener principal
    const r1 = await axios({
      method: 'PROPFIND', url: 'https://caldav.icloud.com/',
      auth: { username: user, password: pass },
      headers: { 'Content-Type': 'application/xml', 'Depth': '0' },
      data: `<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>`,
      timeout: 10000, validateStatus: () => true
    });
    log.push(`PROPFIND raíz → HTTP ${r1.status}`);
    if (r1.status !== 207) {
      log.push(`❌ Falló: ${String(r1.data).slice(0, 200)}`);
      return res.type('text/plain').send(log.join('\n'));
    }
    const principalMatch = String(r1.data).match(/<href[^>]*>([^<]+\/principal\/)<\/href>/);
    const principalPath = principalMatch?.[1];
    log.push(`✅ Principal: ${principalPath}`);

    // Paso 2: PROPFIND en principal → obtener calendar-home-set
    const r2 = await axios({
      method: 'PROPFIND', url: `https://caldav.icloud.com${principalPath}`,
      auth: { username: user, password: pass },
      headers: { 'Content-Type': 'application/xml', 'Depth': '0' },
      data: `<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-home-set/></d:prop></d:propfind>`,
      timeout: 10000, validateStatus: () => true
    });
    log.push(`PROPFIND principal → HTTP ${r2.status}`);
    const homeMatch = String(r2.data).match(/<href[^>]*>([^<]+\/calendars\/)<\/href>/);
    const homePath = homeMatch?.[1];
    log.push(`✅ Calendar home: ${homePath}`);
    if (homePath) {
      const homeUrl = homePath.startsWith('http') ? homePath : `https://caldav.icloud.com${homePath}`;
      log.push(`URL completa: ${homeUrl}`);

      // Paso 3: listar calendarios disponibles via PROPFIND
      const r3 = await axios({
        method: 'PROPFIND', url: homeUrl,
        auth: { username: user, password: pass },
        headers: { 'Content-Type': 'application/xml', 'Depth': '1' },
        data: `<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:displayname/><d:resourcetype/><c:supported-calendar-component-set/></d:prop></d:propfind>`,
        timeout: 10000, validateStatus: () => true
      });
      log.push(`PROPFIND calendarios → HTTP ${r3.status}`);

      // Extraer todos los calendarios (href + displayname)
      const xmlCals = String(r3.data);
      const responses = xmlCals.match(/<response[^>]*>[\s\S]*?<\/response>/g) || [];
      const calendarios = [];
      for (const resp of responses) {
        const hrefM = resp.match(/<href[^>]*>([^<]+)<\/href>/);
        const nameM = resp.match(/<displayname[^>]*>([^<]*)<\/displayname>/);
        const isCalendar = resp.includes('calendar') && !resp.includes('addressbook');
        if (hrefM && isCalendar) {
          const calHref = hrefM[1];
          const calName = nameM?.[1] || '(sin nombre)';
          if (calHref !== homePath && calHref !== '/') {
            calendarios.push({ href: calHref, name: calName });
            log.push(`  📅 Calendario: "${calName}" → ${calHref}`);
          }
        }
      }

      if (calendarios.length === 0) {
        log.push(`⚠️ No se encontraron calendarios. XML completo:\n${xmlCals.slice(0, 800)}`);
      } else {
        // Paso 4: crear evento en el primer calendario disponible
        const cal = calendarios[0];
        const calUrl = cal.href.startsWith('http') ? cal.href : `https://p54-caldav.icloud.com${cal.href}`;
        const { v4: uuidTest } = require('uuid');
        const uid = uuidTest();
        const hoy = new Date().toISOString().slice(0,10).replace(/-/g,'');
        const vcal = `BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:-//JoniAgent//Test//ES\nBEGIN:VEVENT\nUID:${uid}\nDTSTAMP:${new Date().toISOString().replace(/[-:]/g,'').replace(/\.\d{3}/,'')}\nDTSTART;TZID=America/Montevideo:${hoy}T120000\nDTEND;TZID=America/Montevideo:${hoy}T130000\nSUMMARY:Test JoniAgent\nEND:VEVENT\nEND:VCALENDAR`;
        const r4 = await axios({
          method: 'PUT', url: `${calUrl}${uid}.ics`,
          auth: { username: user, password: pass },
          headers: { 'Content-Type': 'text/calendar; charset=utf-8', 'If-None-Match': '*' },
          data: vcal, timeout: 10000, validateStatus: () => true
        });
        log.push(`PUT en "${cal.name}" → HTTP ${r4.status}`);
        if (r4.status >= 200 && r4.status < 300) {
          log.push(`✅ EVENTO CREADO — buscá "Test JoniAgent" en el iPhone`);
          log.push(`CALENDAR_URL para guardar en config: ${calUrl}`);
        } else {
          log.push(`❌ Error HTTP ${r4.status}: ${String(r4.data).slice(0, 600)}`);
          // Probar con los otros calendarios
          log.push(`\nProbando con otros calendarios...`);
          for (const calAlt of calendarios.slice(1, 5)) {
            const calAltUrl = calAlt.href.startsWith('http') ? calAlt.href : `https://p54-caldav.icloud.com${calAlt.href}`;
            if (calAlt.href.includes('inbox') || calAlt.href.includes('outbox') || calAlt.href.includes('notification')) continue;
            const uid2 = require('crypto').randomUUID();
            const rAlt = await axios({
              method: 'PUT', url: `${calAltUrl}${uid2}.ics`,
              auth: { username: user, password: pass },
              headers: { 'Content-Type': 'text/calendar; charset=utf-8', 'If-None-Match': '*' },
              data: vcal.replace(uid, uid2), timeout: 10000, validateStatus: () => true
            });
            log.push(`  "${calAlt.name}" (${calAlt.href}) → HTTP ${rAlt.status}${rAlt.status >= 200 && rAlt.status < 300 ? ' ✅ FUNCIONA' : ': ' + String(rAlt.data).slice(0,100)}`);
            if (rAlt.status >= 200 && rAlt.status < 300) break;
          }
        }
      }
    }
  } catch (e) {
    log.push(`❌ Error: ${e.message}`);
  }

  res.type('text/plain').send(log.join('\n'));
});

app.get('/test-resumen', async (req, res) => {
  res.send('Enviando resumen diario... revisá tu WhatsApp.');
  try {
    const resumen = await generarResumenMatutino();
    await enviarWhatsApp(process.env.NUMERO_ADMIN, resumen);
  } catch (e) { console.error('Error test resumen:', e.message); }
});

app.get('/test-lunes', async (req, res) => {
  res.send('Enviando informe de lunes... revisá tu WhatsApp.');
  try {
    const informe = await generarInformeLunes();
    await enviarWhatsApp(process.env.NUMERO_ADMIN, informe);
  } catch (e) { console.error('Error test lunes:', e.message); }
});


app.get('/health', (req, res) => {
  res.json({ status: 'ok', agente: 'Joni Agent v1.0', timestamp: new Date().toISOString() });
});

// ─── ARRANQUE ─────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🤖 Joni Agent v1.0 corriendo en puerto ${PORT}`);
  console.log(`📡 Webhook: POST /webhook`);
  console.log(`💚 Health: GET /health`);
});
