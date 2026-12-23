// Se corre con: node pruebas/todo.js  (o node pruebas/prompt.js)
//
// El prompt es lo que el bot "sabe". Si se rompe, el bot deja de saber que una
// acción existe y te contesta que no puede hacer algo que sí puede — que es
// exactamente lo que pasaba antes, cuando cada sistema tenía su copia.
//
// Acá se verifica que el texto siga siendo uno solo y que cada sistema use lo
// suyo donde corresponde.
const RAIZ = require("path").join(__dirname, "..");
const Database = require("better-sqlite3");
const prompt = require(RAIZ + "/prompt.js");

const db = new Database(":memory:");
db.exec(`
  CREATE TABLE transacciones (id INTEGER PRIMARY KEY AUTOINCREMENT, fecha TEXT, concepto TEXT,
    detalle TEXT, ingreso REAL DEFAULT 0, egreso REAL DEFAULT 0, proveedor TEXT, es_cc INTEGER DEFAULT 0, fuente TEXT);
  CREATE TABLE stock_productos (id INTEGER PRIMARY KEY AUTOINCREMENT, nombre TEXT, categoria TEXT,
    unidad TEXT, cantidad REAL, precio_unitario REAL);
  CREATE TABLE lotes (id INTEGER PRIMARY KEY AUTOINCREMENT, nombre TEXT, hectareas REAL, ha_sembrables REAL);
  CREATE TABLE ordenes_trabajo (id INTEGER PRIMARY KEY AUTOINCREMENT, numero INTEGER, anio INTEGER,
    lote TEXT, titulo TEXT, estado TEXT, hectareas REAL, total_planificado REAL, total_ejecutado REAL);
`);
db.prepare("INSERT INTO transacciones (fecha,concepto,egreso) VALUES ('2026-12-01','ALIMENTO',1200)").run();

const deps = {
  db,
  eventos: { ACCIONES: "[ACC-EV]", INSTRUCCIONES: "[INS-EV]",
             resumen: () => ({ lluvia: { mes: 45, anio: 820, ultima: { mm: 12, fecha: "2026-12-20", hace_dias: 3 }, alerta_seca: null } }) },
  cheques: { ACCIONES: "[ACC-CH]" },
  FILTRO_OPERATIVO: "1=1",
  CATEGORIAS: ["ALIMENTACION CRIA", "COMBUSTIBLE CAMPO", "OTROS"],
  fmt: n => Number(n || 0).toLocaleString("es-AR"),
  getTipoCambio: async () => 40.59,
  getUltimasTransacciones: () => [{ fecha: "2026-12-01", concepto: "ALIMENTO", egreso: 1200 }],
  getResumenCuentasCorrientes: () => [{ proveedor: "NUTRIVET", saldo: 1806.26 }],
  getChequesPendientes: () => [],
  getInversoresActivos: () => [{ id: 1, inversor: "PABLO", capital: 10000, tasa: 0.08, fecha_ingreso: "2026-08-15" }],
  calcularDeudaInversor: () => 10500,
  getCicloActual: () => ({ ciclo: "26/27" }),
  getInformeCiclo: () => ({ ciclo: { label: "2026/27" }, totalEgresos: 95023, totalIngresos: 110000,
                            totalMovimientos: 1237, rows: [{ concepto: "ALIMENTO", total_egreso: 42000 }] }),
  getDetalleCuentasParaBot: () => [{ proveedor: "NUTRIVET", compras: 5000, pagos: 3193.74, saldo: 1806.26 }]
};

const ok = [], mal = [];
const chequear = (t, c, d) => (c ? ok : mal).push(t + (c ? "" : "  ← " + d));

(async () => {
  const I = await prompt.construir(deps, prompt.IMPROLUX);
  const A = await prompt.construir(deps, prompt.AMAKAIK);

  chequear("Improlux arma su prompt", I.length > 5000, `solo ${I.length} caracteres`);
  chequear("Amakaik arma su prompt", A.length > 5000, `solo ${A.length} caracteres`);

  chequear("cada uno dice su nombre",
    I.includes("de IMPROLUX") && !I.includes("de AMAKAIK") && A.includes("de AMAKAIK") && !A.includes("de IMPROLUX"),
    "se cruzaron los nombres");
  chequear("cada uno nombra su campo",
    I.includes("LA AMISTAD") && !I.includes("LAS TRANQUERAS") && A.includes("LAS TRANQUERAS") && !A.includes("LA AMISTAD"),
    "se cruzaron los campos");

  // Lo importante: fuera del nombre y el campo, el texto tiene que ser EL MISMO.
  // Si alguien edita el prompt de un sistema solo, esto falla.
  const norm = s => s.replace(/IMPROLUX|AMAKAIK/g, "X").replace(/LA AMISTAD|LAS TRANQUERAS/g, "C");
  chequear("los dos sistemas comparten exactamente el mismo texto base", norm(I) === norm(A),
    "el texto base difiere — alguien editó uno solo");

  // Las acciones que el bot tiene que saber que existen
  for (const acc of ["registrar_transaccion", "pago_proveedor", "nuevo_inversor", "pago_parcial_inversor",
                     "editar_inversor", "borrar_inversor", "deshacer_pago_inversor", "nuevo_cheque"])
    chequear(`el bot sabe que existe ${acc}`, I.includes(acc), "no está documentada en el prompt");

  chequear("llegan las acciones de cheques de terceros", I.includes("[ACC-CH]"), "falta el bloque de cheques");
  chequear("llegan las acciones de eventos de campo", I.includes("[ACC-EV]"), "falta el bloque de eventos");
  chequear("llega la explicación completa de cuentas corrientes",
    I.includes("YA CALCULADOS") && A.includes("YA CALCULADOS"), "algún sistema quedó con la versión pobre");

  chequear("el catálogo compartido no trae moneda de nadie",
    !/DÓLARES|dólares|USD|BROU|KG CARNE/.test(prompt.ACCIONES_COMUNES),
    "alguien metió moneda en el archivo compartido: eso contamina a los tres sistemas");

  console.log(ok.map(x => "  ✓ " + x).join("\n"));
  if (mal.length) { console.log("\n" + mal.map(x => "  ✗ " + x).join("\n")); process.exit(1); }
  console.log(`\n  ${ok.length}/${ok.length} pasaron.`);
})();
