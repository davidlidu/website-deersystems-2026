#!/usr/bin/env python3
"""
Generador de propuestas DeerSystems.

Uso:
    python3 generar_propuesta.py contenido.json plantilla-propuesta.html carpeta_salida/

- contenido.json: SOLO el contenido del cliente (ver CLAUDE.md, "Esquema de contenido").
- Agrega automáticamente lo fijo: ficha de portada, eslogan, trayectoria, contacto y botón.
- Valida la estructura y la coherencia de horas y precios. Si algo falla, NO genera el
  archivo y lista todos los errores para corregirlos en contenido.json.
"""
import json, os, re, sys, pathlib, unicodedata, datetime, calendar

# --------------------------------------------------------------------------
# Datos fijos de DeerSystems (no van en contenido.json)
# --------------------------------------------------------------------------
CONTACTO = {
    "name": "David Lidueñas Gil",
    "role": "CEO",
    "email": "ceo@deersystems.net",
    "web": "deersystems.net",
    "legal": "NIT 1036658641-8 · Persona natural",
}
ESLOGAN = "Sistemas conectados que trabajan por ti."

# Medios de pago (siempre, en COP y en USD). Se muestran en la diapositiva "Medios de pago" y en el cierre.
# El QR de Bre-B va incrustado en la plantilla (window.DS_QR_PAGO); aquí solo se dice si se muestra.
MEDIOS_PAGO = {
    "titular": "David Lidueñas Gil · NIT 1036658641-8",
    "medios": [
        {"nombre": "Transferencia Bancolombia", "detalle": "Cuenta de ahorros", "valor": "236-982348-14"},
        {"nombre": "Nequi", "detalle": "Número celular", "valor": "312 876 5844"},
        {"nombre": "Llave Bre-B", "detalle": "Desde la app de cualquier banco", "valor": "@deersystems"},
    ],
    "qr": True,
    "resumen": "Transferencia Bancolombia, Nequi, llave Bre-B o QR",
}
PRESENTA = "David Lidueñas Gil · DeerSystems"
VIGENCIA = "30 días calendario"
OG_IMAGE = {"url": "https://deersystems.net/img/og-image.png", "w": 1200, "h": 630,
            "alt": "DeerSystems · Sistemas conectados que trabajan por ti"}

TRAYECTORIA = {
    "role": "trayectoria",
    "eyebrow": "Trayectoria",
    "title": "Más de 10 años desarrollando web y más de 12 sitios en producción.",
    "stats": [
        {"figure": "10+", "label": "años desarrollando web"},
        {"figure": "12+", "label": "sitios en producción para clientes reales"},
        {"figure": "3", "label": "especialidades: WordPress, Shopify y sitios web a medida"},
    ],
    "groups": [
        {"label": "WordPress", "items": [
            ["Latam Motos", "https://latammotos.com"],
            ["Propiedades Nakama", "https://propiedadesnakama.com"],
            ["Frotex", "https://frotex.com"],
            ["Made Mármol", "https://mademarmol.co"],
            ["LendingSpot", "https://lendingspot.net"]]},
        {"label": "Shopify · E-Commerce", "variant": "ai", "items": [
            ["Licores Medellín", "https://licoresmedellin.com"],
            ["Santiago Corazón", "https://santiagocorazon.org"],
            ["Tom Lampert", "https://tomlampert.com"],
            ["PL Sportswear", "https://plsportswear.com"]]},
        {"label": "Sitios web a medida", "items": [
            ["Call to Action Plus", "https://calltoactionplus.com"],
            ["Hesvor", "https://hesvor.com"],
            ["Primo Team", "https://primoteam.com"],
            ["Plan Libre", "https://www.planlibre.co"]]},
    ],
    "tags": ["Portafolio en deersystems.net"],
}

# En Partners, los sitios de la trayectoria salen del portafolio que se edita ahí: llegan en un JSON con los grupos
# ([nombre, url, captura|None] por plataforma). Sin él (en el computador), se usan los de arriba.
def _portafolio():
    ruta = os.environ.get("COTIZADOR_PORTAFOLIO")
    if not ruta: return
    try:
        grupos = json.loads(pathlib.Path(ruta).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return
    if isinstance(grupos, list) and grupos: TRAYECTORIA["groups"] = grupos
_portafolio()

# role -> (type, etiqueta del menú)
ROLES = {
    "portada":      ("cover",    "Bienvenida"),
    "contexto":     ("split",    "El reto"),
    "alternativas": ("cards",    "Tus opciones"),
    "alcance":      ("cards",    "Qué incluye"),
    "detalle":      ("table",    "En detalle"),
    "comparativo":  ("table",    "Cara a cara"),
    "inversion":    ("pricing",  "Tu inversión"),
    "pagos":        ("schedule", "Cómo pagas"),
    "medios":       ("methods",  "Dónde pagas"),
    "cronograma":   ("timeline", "Ruta de trabajo"),
    "requisitos":   ("twocol",   "Lo que necesitamos"),
    "trayectoria":  ("proof",    "Por qué DeerSystems"),
    "cierre":       ("closing",  "Empecemos"),
}

# Cómo se llaman las opciones en toda la propuesta (menú, plan de pagos, aprobación).
# meta.etiqueta: "Fase", "Módulo", "Plan" u "Opción". Por defecto "Fase" si son combinables y "Opción" si no.
ETIQUETAS = {"fase": "Fase", "modulo": "Módulo", "plan": "Plan", "opcion": "Opción", "etapa": "Etapa"}
ETIQ = "Opción"
# Menú de "alternativas" según la etiqueta
MENU_ALTERNATIVAS = {"Fase": "Las fases", "Módulo": "Los módulos", "Plan": "Los planes", "Etapa": "Las etapas"}

# Orden obligatorio. Las marcadas con * dependen del número de opciones.
ORDEN = ["portada", "contexto", "alternativas*", "alcance", "detalle+", "comparativo*",
         "inversion", "cronograma", "requisitos", "trayectoria", "cierre"]

ERR = []
def err(msg): ERR.append(msg)

# --------------------------------------------------------------------------
# Utilidades
# --------------------------------------------------------------------------
def horas(v):
    """'1,5 h' -> 1.5 · '58.0' -> 58.0 · 'Incluido' -> None"""
    if v is None: return None
    if isinstance(v, (int, float)): return float(v)
    t = str(v).lower().replace("h", "").replace(" ", "").strip()
    if not t or not re.fullmatch(r"[\d.,]+", t): return None
    if "," in t: t = t.replace(".", "").replace(",", ".")
    try: return float(t)
    except ValueError: return None

def pesos(v):
    d = re.sub(r"[^\d]", "", str(v or ""))
    return int(d) if d else None

def fmt_h(x):
    return (str(int(x)) if float(x).is_integer() else str(x).replace(".", ",")) + " h"

def textos(o):
    if isinstance(o, str): yield o
    elif isinstance(o, dict):
        for v in o.values(): yield from textos(v)
    elif isinstance(o, list):
        for v in o: yield from textos(v)

EMOJI = re.compile("[\U0001F300-\U0001FAFF☀-➿⭐✅]")

def norm(s):
    return unicodedata.normalize("NFKD", str(s)).encode("ascii", "ignore").decode().lower().strip()

# --------------------------------------------------------------------------
# Construcción
# --------------------------------------------------------------------------
def construir(c):
    meta = c.get("meta") or {}
    global MONEDA, ETIQ, ANIO
    et = meta.get("etiqueta")
    if et:
        ETIQ = ETIQUETAS.get(norm(et))
        if not ETIQ: err(f"meta.etiqueta debe ser una de {list(ETIQUETAS.values())}."); ETIQ = "Opción"
    else:
        ETIQ = "Fase" if meta.get("combinables") is True else "Opción"
    MONEDA = str(meta.get("moneda", "COP")).upper()
    anio = re.search(r"\b(20\d\d)\b", str(meta.get("fecha", "")))
    ANIO = int(anio.group(1)) if anio else None
    if MONEDA not in ("COP", "USD"): err("meta.moneda debe ser 'COP' o 'USD'.")
    for k in ("cliente", "nro", "tipo", "titulo", "fecha"):
        if not str(meta.get(k, "")).strip(): err(f"meta.{k} es obligatorio.")
    nro = str(meta.get("nro", ""))
    if nro and not re.fullmatch(r"\d{5}", nro): err("meta.nro debe tener 5 dígitos.")
    opciones = meta.get("opciones") or []          # [] = un solo servicio
    ids = [o["id"] for o in opciones]
    variantes = {o["id"]: o["variante"] for o in opciones if o.get("variante")}
    if len(opciones) == 1: err("meta.opciones: usa [] para un solo servicio o 2+ opciones.")

    tipo = re.sub(r"\s+", "_", str(meta.get("tipo", "")).strip())
    cliente = re.sub(r"\s+", "", str(meta.get("cliente", "")))
    archivo = f"Propuesta_{tipo}_{cliente}_{nro}"
    meta_out = {"cliente": meta.get("cliente"), "nro": nro, "tipo": meta.get("tipo"),
                "titulo": meta.get("titulo"), "archivo": archivo}
    desc = str(meta.get("descripcion", "")).strip()
    if not 70 <= len(desc) <= 160:
        err(f"meta.descripcion es obligatoria y debe tener entre 70 y 160 caracteres (tiene {len(desc)}). Es el texto que se ve al compartir el enlace.")
    meta_out["seo"] = {"titulo": f"{meta.get('titulo')} · Propuesta DS-{nro}", "descripcion": desc,
                       "url": meta.get("url", "")}

    slides = [dict(s) for s in c.get("slides", [])]
    if any(s.get("role") == "trayectoria" for s in slides):
        err("No incluyas 'trayectoria' en contenido.json: el generador la agrega siempre.")
    slides = [s for s in slides if s.get("role") != "trayectoria"]
    pos = next((i for i, s in enumerate(slides) if s.get("role") == "cierre"), len(slides))
    slides.insert(pos, json.loads(json.dumps(TRAYECTORIA)))
    if any(s.get("role") == "pagos" for s in slides):
        err("No incluyas 'pagos' en slides: defínelo en meta.pagos y el generador arma la diapositiva.")
    slides = [s for s in slides if s.get("role") != "pagos"]
    # Con un solo pago (pago único) no hay diapositiva "Plan de pagos": una tabla de una fila no aporta.
    con_plan = n_pagos(meta.get("pagos")) > 1
    if con_plan:
        inv = next((i for i, s in enumerate(slides) if s.get("role") == "inversion"), None)
        if inv is not None: slides.insert(inv + 1, {"role": "pagos"})
    if any(s.get("role") == "medios" for s in slides):
        err("No incluyas 'medios' en slides: el generador agrega los medios de pago.")
    slides = [s for s in slides if s.get("role") != "medios"]
    if True:   # los medios de pago van siempre, en COP y en USD
        ult = next((i for i, s in reversed(list(enumerate(slides))) if s.get("role") in ("inversion", "pagos")), None)
        if ult is not None: slides.insert(ult + 1, {"role": "medios"})

    # --- orden y presencia ---
    roles = [s.get("role") for s in slides]
    for i, r in enumerate(roles, 1):
        if r not in ROLES: err(f"Diapositiva {i}: role '{r}' no existe. Usa: {', '.join(ROLES)}.")
    esperado = []
    for r in ORDEN:
        base = r.rstrip("*+")
        if r.endswith("*"):
            if base == "alternativas" and opciones: esperado.append(base)
            if base == "comparativo" and (opciones or "comparativo" in roles): esperado.append(base)
        elif r.endswith("+"):
            n = max(1, len(opciones))
            esperado += [base] * n
        else:
            esperado.append(base)
            if base == "inversion" and con_plan: esperado.append("pagos")
            if base == "inversion": esperado.append("medios")
    if roles != esperado:
        err("Estructura incorrecta.\n      Esperado: " + " → ".join(esperado) +
            "\n      Recibido: " + " → ".join(map(str, roles)))

    # --- defaults y tipo por role ---
    for s in slides:
        r = s.get("role")
        if r not in ROLES: continue
        s["type"], menu = ROLES[r]
        if r == "detalle" and s.get("option"):
            o = next((x for x in opciones if x.get("id") == s["option"]), {})
            menu = f"{ETIQ} {s['option']}" + (f" · {o['nombre']}" if o.get("nombre") else "")
        if r == "alternativas":
            menu = MENU_ALTERNATIVAS.get(ETIQ, menu)
        s.setdefault("menu", menu)
        if r == "alcance": s["eyebrow"] = "Qué incluye"
        if r == "comparativo": s["wide"] = True
        if r == "cronograma" and variantes: s["variants"] = variantes
        if r == "portada":
            s.setdefault("slogan", ESLOGAN)
            ficha = ([["Agencia", meta["agencia"]], ["Cliente final", meta.get("cliente")]]
                     if meta.get("agencia") else [["Cliente", meta.get("cliente")]])
            ficha += [["Fecha", meta.get("fecha")], ["Vigencia", meta.get("vigencia", VIGENCIA)],
                      ["Presenta", PRESENTA]]
            s["ficha"] = ficha
            s.setdefault("eyebrow", f"Propuesta N.º DS-{nro}")
        if r == "inversion" and meta.get("pagos") and s.get("payment"):
            err("Inversión: si usas meta.pagos no escribas 'payment'; el generador lo arma.")
        if r == "cierre":
            s["bg"] = "soft"
            s["contact"] = CONTACTO
            # Publicada en propuestas.deersystems.net, el botón abre el formulario de aprobación
            # (/{slug}/aprobar); abierta como archivo, queda el correo de respaldo.
            s.setdefault("cta", {"label": "Aprobar la propuesta",
                                 "href": f"mailto:{CONTACTO['email']}?subject=Aprobaci%C3%B3n%20propuesta%20DS-{nro}"})
            s.setdefault("secondary", {"label": "Ver portafolio", "href": "https://deersystems.net/"})

    precios = validar(slides, opciones, ids, meta)
    # Si las opciones se llaman "Fase", la columna del cronograma en el detalle pasa a "Etapa" para no confundirlas.
    if ETIQ in ("Fase", "Etapa"):
        otro = "Etapa" if ETIQ == "Fase" else "Paso"
        for s in slides:
            if s.get("role") == "detalle":
                s["columns"] = [otro if c == "Fase" else c for c in s.get("columns", [])]
    if not ERR:
        meta_out["aprobacion"] = aplicar_precios(slides, meta, opciones, ids, precios)
    # Horas del cronograma con coma decimal ("3,5"), igual que en el detalle
    num = lambda v: fmt_h(horas(v) or 0)[:-2] if horas(v) is not None else v
    for st in (next((x for x in slides if x.get("role") == "cronograma"), {}) or {}).get("steps", []):
        h = st.get("hours")
        st["hours"] = {k: num(v) for k, v in h.items()} if isinstance(h, dict) else num(h)
    return {"meta": meta_out, "slides": slides}, archivo

# --------------------------------------------------------------------------
# Validación de contenido y coherencia
# --------------------------------------------------------------------------
REQ = {
    "cover": ["title", "accent", "lead"],
    "split": ["eyebrow", "title", "left", "right"],
    "cards": ["eyebrow", "title", "cards"],
    "table": ["eyebrow", "title", "columns", "rows", "total"],
    "pricing": ["eyebrow", "title", "plans", "notes"],
    "timeline": ["eyebrow", "title", "steps", "callout"],
    "twocol": ["eyebrow", "title", "left", "right"],
    "closing": ["eyebrow", "title", "summary"],
}

def validar(slides, opciones, ids, meta):
    get = lambda r: [s for s in slides if s.get("role") == r]

    for i, s in enumerate(slides, 1):
        t = s.get("type")
        for k in REQ.get(t, []):
            if not s.get(k): err(f"Diapositiva {i} ({s.get('role')}): falta '{k}'.")
        tit = (s.get("accent") if t == "cover" else s.get("title")) or ""
        if tit and not tit.strip().endswith("."):
            err(f"Diapositiva {i} ({s.get('role')}): el titular debe terminar en punto.")
        if len(s.get("tags", [])) > 3: err(f"Diapositiva {i}: máximo 3 tags.")
        for txt in textos(s):
            if EMOJI.search(txt): err(f"Diapositiva {i}: sin emojis ({txt[:40]}…).")
            if re.search(r"<[a-zA-Z/][^>]*>", txt): err(f"Diapositiva {i}: sin HTML en los textos.")
            if "por confirmar" in txt.lower(): err(f"Diapositiva {i}: no dejes datos 'por confirmar' ({txt[:50]}…). Usa el valor por defecto o pregunta.")
        for blk in [s] + list(s.get("cards", [])) + [s.get("left") or {}, s.get("right") or {}]:
            if isinstance(blk, dict) and len(blk.get("items", [])) > 6:
                err(f"Diapositiva {i}: máximo 6 ítems por lista.")

    # Alcance general: 2-4 columnas
    for s in get("alcance"):
        if not 2 <= len(s.get("cards", [])) <= 4: err("Alcance general: entre 2 y 4 columnas.")
        s["cols"] = len(s.get("cards", [])) or 3

    # Alternativas
    for s in get("alternativas"):
        if len(s.get("cards", [])) != len(opciones): err("Alternativas: una tarjeta por opción.")
        s["cols"] = len(opciones) or 2

    # Cronograma
    crono = (get("cronograma") or [None])[0]
    pasos = {}
    if crono:
        st = crono.get("steps", [])
        if not 3 <= len(st) <= 6: err("Cronograma: entre 3 y 6 pasos.")
        for j, p in enumerate(st, 1):
            if not p.get("when"): err(f"Cronograma paso {j}: falta 'when' (p. ej. 'Semana 1', 'Semanas 2–5', 'Día 1').")
            if "hours" not in p: err(f"Cronograma paso {j}: falta 'hours' (usa 0 si no lleva horas).")
            h = p.get("hours", 0)
            if opciones:
                if not isinstance(h, dict) or set(h) != set(ids):
                    if h not in (0, "0"):
                        err(f"Cronograma paso {j}: con opciones, 'hours' es un objeto {{{', '.join(ids)}}}.")
                    h = {k: 0 for k in ids}
                pasos[norm(p.get("title"))] = {k: horas(v) or 0 for k, v in h.items()}
            else:
                pasos[norm(p.get("title"))] = {"_": horas(h) or 0}

    # Detalle
    totales, precios = {}, {}
    for s in get("detalle"):
        op = s.get("option") or "_"
        lbl = "Detalle" if op == "_" else f"Detalle {op}"
        if opciones and op not in ids: err(f"Detalle: 'option' debe ser una de {ids}.")
        if not opciones and s.get("option"): err("Detalle: sin opciones, no uses 'option'.")
        cols = s.get("columns", [])
        if cols[:1] != ["Actividad"] or cols[-1:] != ["Horas"] or "Fase" not in cols:
            err(f"{lbl}: las columnas deben ser ['Actividad', ..., 'Fase', 'Horas'].")
            continue
        s["numeric"] = True
        fi = cols.index("Fase")
        suma, por_fase = 0.0, {}
        for row in s.get("rows", []):
            if len(row) != len(cols): err(f"{lbl}: la fila '{row[0]}' no tiene {len(cols)} columnas."); continue
            h = horas(row[-1])
            if h is None: continue
            suma += h
            f = norm(row[fi])
            if crono and f not in pasos:
                err(f"{lbl}: la fase '{row[fi]}' no coincide con ningún paso del cronograma ({', '.join(p['title'] for p in crono['steps'])}).")
            por_fase[f] = por_fase.get(f, 0) + h
        tot = horas((s.get("total") or [None])[-1])
        if tot is None or abs(tot - suma) > 0.01:
            err(f"{lbl}: las filas suman {fmt_h(suma)} y el total dice {(s.get('total') or ['?'])[-1]}.")
        totales[op] = suma
        if crono:
            for f, hs in pasos.items():
                key = op if opciones else "_"
                if abs(hs.get(key, 0) - por_fase.get(f, 0)) > 0.01:
                    err(f"Cronograma vs. {lbl.lower()}: el paso '{f}' tiene {fmt_h(hs.get(key, 0))} y las actividades de esa fase suman {fmt_h(por_fase.get(f, 0))}.")
        a = s.get("aside") or {}
        if not a.get("figure"): err(f"{lbl}: falta el precio en 'aside.figure'.")
        precios[op] = pesos(a.get("figure"))
        tarifa = meta.get("tarifa")
        if tarifa and precios[op] and abs(precios[op] - suma * tarifa) > 1:
            err(f"{lbl}: {fmt_h(suma)} × ${tarifa:,} = ${int(suma*tarifa):,} y el precio dice {a.get('figure')}.".replace(",", "."))

    # Inversión
    for s in get("inversion"):
        planes = s.get("plans", [])
        if len(planes) != max(1, len(opciones)): err("Inversión: un plan por opción.")
        for k, p in enumerate(planes):
            op = ids[k] if opciones and k < len(ids) else "_"
            if precios.get(op) and pesos(p.get("price")) != precios[op]:
                err(f"Inversión: el plan '{p.get('name')}' dice {p.get('price')} y su detalle dice {precios[op]:,}.".replace(",", "."))
            if opciones and variantes_ok(opciones, ids[k]): p.setdefault("chipVariant", "ai")
        pay = s.get("payment", {}).get("steps", [])
        pct = sum(pesos(x.get("value")) or 0 for x in pay)
        if pay and pct != 100: err(f"Inversión: la forma de pago suma {pct}% y debe sumar 100%.")

    # Cierre: deben aparecer los precios
    for s in get("cierre"):
        vals = " ".join(str(v) for _, v in s.get("summary", []))
        for op, pr in precios.items():
            final = pr
            d = descuento_de(meta, "" if op == "_" else op)
            if pr and d:
                final = round(pr * (1 - float(d["porcentaje"]) / 100)) if "porcentaje" in d else pr - (pesos(d.get("valor")) or 0)
            dig = re.sub(r"[^\d ]", "", vals).split()
            if pr and str(pr) not in dig and str(final) not in dig:
                err(f"Cierre: el resumen no incluye el precio de {'la opción ' + op if op != '_' else 'la propuesta'}.")
    return precios

# --------------------------------------------------------------------------
# Descuentos y plan de pagos
# --------------------------------------------------------------------------
MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto",
         "septiembre", "octubre", "noviembre", "diciembre"]
PERIODOS = {"semana": ("Semana", "semanales", 7), "quincena": ("Quincena", "quincenales", 14),
            "mes": ("Mes", "mensuales", None)}

MONEDA = "COP"   # meta.moneda: "COP" (por defecto) o "USD"
def cop(n):
    if MONEDA == "USD" and abs(n - round(n)) > 1e-9:
        ent, cen = divmod(int(round(n * 100)), 100)
        return f"${ent:,}".replace(",", ".") + f",{cen:02d}"
    return f"${int(round(n)):,}".replace(",", ".")
def pct_txt(x): return (str(int(x)) if float(x).is_integer() else f"{x:.1f}".replace(".", ",")) + "%"
def fecha_es(d): return f"{d.day} de {MESES[d.month - 1]} de {d.year}"
DIAS = ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"]
ANIO = None   # año de meta.fecha: en el pago único la fecha se escribe sin año si es el mismo
def dia_es(d):
    """'viernes 11 de diciembre' (con el año si no es el de la propuesta)."""
    t = f"{DIAS[d.weekday()]} {d.day} de {MESES[d.month - 1]}"
    return t if d.year == ANIO else f"{t} de {d.year}"

def n_pagos(pg):
    """Cuántos pagos define meta.pagos (0 si no hay o no se puede saber)."""
    if not isinstance(pg, dict): return 0
    if "plan" in pg: return len(pg.get("plan") or [])
    try: return (1 if float(pg.get("abono", 0) or 0) else 0) + int(pg.get("cuotas", 0) or 0)
    except (TypeError, ValueError): return 0

def pct_num(v):
    """'16,67%' -> 16.67 · '100%' -> 100.0 · sin número -> None"""
    m = re.search(r"\d+(?:[.,]\d+)?", str(v or ""))
    return float(m.group().replace(",", ".")) if m else None

def coincide(texto, filas, resumen):
    """¿La forma de pago escrita en el cierre dice lo mismo que el plan de pagos?"""
    t = norm(texto)
    if t == norm(resumen): return True
    esperados = [round(p, 2) for _, _, p in filas]
    pcts = [round(pct_num(x), 2) for x in re.findall(r"\d+(?:[.,]\d+)?\s*%", str(texto))]
    unico = "unico" in t or "un solo pago" in t or "de contado" in t
    if unico and len(filas) != 1: return False
    if not pcts: return True                # texto sin porcentajes (p. ej. "Pago único", "Según el plan de pagos")
    if pcts == esperados: return True
    resto = len(esperados) - len(pcts)      # "Abono 30% + 4 pagos semanales"
    return resto > 0 and pcts == esperados[:len(pcts)] and bool(re.search(rf"\b{resto}\s+(pagos|cuotas)\b", t))

def sumar_meses(d, n):
    m = d.month - 1 + n; y = d.year + m // 12; m = m % 12 + 1
    return d.replace(year=y, month=m, day=min(d.day, calendar.monthrange(y, m)[1]))

def iso(v, donde):
    try: return datetime.date.fromisoformat(str(v))
    except ValueError: err(f"{donde}: la fecha '{v}' debe ir como AAAA-MM-DD."); return None

def descuento_de(meta, op):
    o = next((x for x in meta.get("opciones") or [] if x.get("id") == op), {})
    return o.get("descuento") if "descuento" in o else meta.get("descuento")

def plan_pagos(pg):
    """Devuelve [(cuando, concepto, porcentaje)], una frase resumen, el título y la fecha ISO de cada pago (o None)."""
    fechas = []
    if "plan" in pg:
        filas = []
        for k, x in enumerate(pg["plan"], 1):
            if not x.get("concepto"): err(f"meta.pagos.plan[{k}]: falta 'concepto'.")
            if x.get("fecha"):
                d = iso(x["fecha"], f"meta.pagos.plan[{k}]"); cuando = fecha_es(d) if d else ""
                fechas.append(d.isoformat() if d else None)
            else:
                cuando = x.get("cuando", ""); fechas.append(None)
            if not cuando and not x.get("fecha"): err(f"meta.pagos.plan[{k}]: falta 'cuando' o 'fecha'.")
            filas.append((cuando, x.get("concepto", ""), float(x.get("porcentaje", 0))))
        resumen = " · ".join(f"{pct_txt(p)} {c.lower()}" for _, c, p in filas) if len(filas) <= 3 else f"{len(filas)} pagos"
        titulo = pg.get("titulo") or f"Tu inversión en {len(filas)} pagos, con fechas claras."
        return filas, resumen, titulo, fechas
    abono = float(pg.get("abono", 0)); n = int(pg.get("cuotas", 0)); per = pg.get("periodo", "semana")
    if per not in PERIODOS: err(f"meta.pagos.periodo debe ser uno de {list(PERIODOS)}."); return [], "", "", []
    if not 0 <= abono < 100: err("meta.pagos.abono debe estar entre 0 y 99."); return [], "", "", []
    if not 1 <= n <= 12: err("meta.pagos.cuotas debe estar entre 1 y 12."); return [], "", "", []
    nombre, plural, dias = PERIODOS[per]
    inicio = iso(pg["inicio"], "meta.pagos.inicio") if pg.get("inicio") else None
    if not abono and n == 1:   # pago único: en la fecha de inicio (o al aprobar)
        return ([(fecha_es(inicio) if inicio else "Al aprobar", "Pago único", 100.0)], "Pago único",
                pg.get("titulo") or "Tu inversión en un solo pago.", [inicio.isoformat() if inicio else None])
    filas = []
    if abono:
        filas.append((fecha_es(inicio) if inicio else "Al aprobar", "Abono inicial", abono))
        fechas.append(inicio.isoformat() if inicio else None)
    resto = 100 - abono
    for k in range(1, n + 1):
        if inicio:
            d = inicio + datetime.timedelta(days=dias * k) if dias else sumar_meses(inicio, k)
            cuando = fecha_es(d); fechas.append(d.isoformat())
        else:
            cuando = f"{nombre} {k}"; fechas.append(None)
        filas.append((cuando, f"Pago {k} de {n}", round(resto / n, 4)))
    pagos_txt = f"{n} pago{'s' if n > 1 else ''} {plural if n > 1 else plural[:-1]}"
    resumen = (f"Abono {pct_txt(abono)} + " if abono else "") + pagos_txt
    titulo = pg.get("titulo") or ((f"Un abono inicial del {pct_txt(abono)} y {pagos_txt}." if abono
                                   else f"Tu inversión en {pagos_txt}."))
    return filas, resumen, titulo, fechas

def repartir(total, porcentajes):
    """Montos redondeados a $1.000 (o $100 si así quedan exactos); el último absorbe la diferencia."""
    exactos = [total * p / 100 for p in porcentajes]
    if MONEDA == "USD":   # dólares: pagos enteros si quedan exactos; si no, al centavo
        exacto = all(abs(x - round(x)) < 1e-6 for x in exactos)
        m = [round(x) if exacto else round(x, 2) for x in exactos]
        m[-1] = round(total - sum(m[:-1]), 2)
        return m
    unidad = next((u for u in (1000, 100) if all(abs(x / u - round(x / u)) < 1e-6 for x in exactos)), 1000)
    m = [int(x / unidad + 0.5) * unidad for x in exactos]
    m[-1] = total - sum(m[:-1])
    return m

def reemplazar_precio(obj, viejo, nuevo):
    pat = re.compile(r"(?<![\d.])\$?\s?" + re.escape(f"{viejo:,}".replace(",", ".")) + r"(?![\d.])")
    if isinstance(obj, str): return pat.sub(cop(nuevo), obj)
    if isinstance(obj, list): return [reemplazar_precio(x, viejo, nuevo) for x in obj]
    if isinstance(obj, dict): return {k: reemplazar_precio(v, viejo, nuevo) for k, v in obj.items()}
    return obj

def aplicar_precios(slides, meta, opciones, ids, precios):
    get = lambda r: [s for s in slides if s.get("role") == r]
    ops = ids or ["_"]
    nombres = {o["id"]: f"{ETIQ} {o['id']} · {o.get('nombre', '')}".rstrip(" ·") for o in opciones}

    # ---- descuentos ----
    finales, info = {}, {}
    for op in ops:
        lista = precios.get(op)
        d = descuento_de(meta, "" if op == "_" else op)
        if not lista: continue
        if not d:
            finales[op] = lista; continue
        if "porcentaje" in d:
            pct = float(d["porcentaje"]); final = round(lista * (1 - pct / 100))
        elif "valor" in d:
            final = lista - int(pesos(d["valor"]) or 0); pct = round((lista - final) / lista * 100, 1)
        else:
            err("descuento: usa 'porcentaje' o 'valor'."); continue
        if not 0 < pct <= 90: err(f"descuento: el porcentaje debe estar entre 1 y 90 (tiene {pct})."); continue
        finales[op] = final
        info[op] = {"was": cop(lista), "off": f"−{pct_txt(pct)}", "saving": f"Ahorras {cop(lista - final)}",
                    "motivo": d.get("motivo", "")}
    if ERR: return

    # Si el descuento cambia la diferencia entre opciones, el texto debe usar la nueva
    if len(ops) >= 2 and info:
        for a_ in ops:
            for b_ in ops:
                if a_ == b_ or not precios.get(a_) or not precios.get(b_): continue
                viejo, nuevo = precios[b_] - precios[a_], finales[b_] - finales[a_]
                if viejo > 0 and viejo != nuevo and cop(viejo) in json.dumps(slides, ensure_ascii=False):
                    err(f"Con el descuento, la diferencia entre la opción {a_} y la {b_} pasa de {cop(viejo)} a {cop(nuevo)}. Actualiza el texto que menciona {cop(viejo)}.")
        if ERR: return

    # Detalle e inversión: precio tachado + final
    for s in get("detalle"):
        op = s.get("option") or "_"
        if op in info:
            s["aside"]["figure"] = cop(finales[op]).replace("$", "$")
            s["aside"]["discount"] = info[op]
    for s in get("inversion"):
        for k, pl in enumerate(s.get("plans", [])):
            op = ops[k] if k < len(ops) else "_"
            if op in info:
                pl["price"] = cop(finales[op]); pl["discount"] = info[op]
        # Mismo descuento en todos los planes: un solo aviso arriba en vez de repetirlo en cada tarjeta
        texto_banner = s.pop("discountText", "")
        planes_d = [pl.get("discount") for pl in s.get("plans", [])]
        if len(planes_d) >= 2 and all(planes_d) and len({(d["off"], d["motivo"]) for d in planes_d}) == 1:
            d0 = planes_d[0]
            texto = texto_banner or ("Descuento en todos los planes" + (f" · {d0['motivo']}" if d0["motivo"] else "") + ".")
            s["discountBanner"] = {"off": d0["off"], "text": texto}

    # Resto del contenido: cualquier mención del precio sin descuento pasa al precio final
    for i, s in enumerate(slides):
        if s.get("role") in ("detalle", "inversion"):
            for k in [k for k in s if k not in ("aside", "plans")]:
                for op in info: s[k] = reemplazar_precio(s[k], precios[op], finales[op])
        else:
            for op in info: slides[i] = s = reemplazar_precio(s, precios[op], finales[op])

    # Cierre: precios con tachado
    for s in get("cierre"):
        nuevo = []
        for lab, val in s.get("summary", []):
            v = val
            for op in info:
                if isinstance(val, str) and cop(finales[op]) in val:
                    v = {"was": info[op]["was"], "value": val, "off": info[op]["off"]}
            nuevo.append([lab, v])
        s["summary"] = nuevo

    # ---- plan de pagos ----
    # De dónde sale la forma de pago: meta.pagos; si no, inversion.payment escrita a mano; si no, 50/50.
    pg = meta.get("pagos")
    pay_inv = next((s["payment"]["steps"] for s in get("inversion") if (s.get("payment") or {}).get("steps")), None)
    unico = None   # pago único de meta.pagos: cuándo, ya legible
    if pg:
        origen = "meta.pagos"
        filas, resumen, titulo, fechas = plan_pagos(pg)
        if ERR: return
        total_pct = round(sum(p for _, _, p in filas), 2)
        if abs(total_pct - 100) > 0.01: err(f"meta.pagos: los porcentajes suman {total_pct}% y deben sumar 100%."); return
        if not 1 <= len(filas) <= 12: err("meta.pagos: entre 1 y 12 pagos."); return
        if len(filas) == 1:
            d = datetime.date.fromisoformat(fechas[0]) if fechas and fechas[0] else None
            unico = dia_es(d) if d else filas[0][0]
            filas = [(unico, filas[0][1], filas[0][2])]
            resumen = f"Pago único · {unico}"
    elif pay_inv:
        # La tarjeta "Cómo se paga" escrita a mano es el plan de pagos real (validar ya comprobó que suma 100%).
        origen = "inversion.payment"
        filas = [(str(x.get("label", "")).strip(), str(x.get("label", "")).strip(), pct_num(x.get("value")) or 0.0) for x in pay_inv]
        resumen = " · ".join(f"{str(x.get('value', '')).strip()} {str(x.get('label', '')).strip()}".strip() for x in pay_inv)
        titulo, fechas = "", [None] * len(filas)
    else:
        origen = "el 50/50 por defecto (no hay meta.pagos ni inversion.payment)"
        filas = [("Al aprobar", "Anticipo", 50.0), ("Antes de la entrega final", "Contra entrega", 50.0)]
        resumen, titulo, fechas = "50% anticipo · 50% contra entrega", "", [None, None]
    montos = {op: repartir(finales[op], [p for _, _, p in filas]) for op in ops if op in finales}

    # Tarjeta "Cómo se paga" de la inversión, con valores
    def valores(j):
        if len(montos) == 1: return cop(next(iter(montos.values()))[j]) + " " + MONEDA
        if pg and pg.get("sobreTotal"):
            return cop(sum(m[j] for m in montos.values())) + " " + MONEDA + " sobre el total"
        if len(montos) > 2: return "Sobre el valor de cada plan"   # con 3+ planes, los valores por plan saturan la tarjeta
        return " · ".join(f"{op}: {cop(m[j])}" for op, m in montos.items())
    for s in get("inversion"):
        if s.get("payment") and not pg: continue      # forma de pago escrita a mano (sin meta.pagos)
        if unico is not None:
            steps = [{"value": "100%", "label": unico, "text": f"Pago único de {valores(0)}."}]
        elif len(filas) <= 3:
            steps = [{"value": pct_txt(p), "label": c, "text": f"{w}. {valores(j)}."} for j, (w, c, p) in enumerate(filas)]
        else:
            ab = filas[0] if filas[0][1] == "Abono inicial" else None
            cuotas = filas[1:] if ab else filas
            steps = ([{"value": pct_txt(ab[2]), "label": "Abono inicial", "text": f"{ab[0]}. {valores(0)}."}] if ab else [])
            steps.append({"value": str(len(cuotas)), "label": "Pagos " + (PERIODOS.get(pg.get("periodo", ""), ("", "programados"))[1] if "plan" not in pg else "programados"),
                          "text": f"Primer pago: {cuotas[0][0][0].lower() + cuotas[0][0][1:]}. Detalle en el plan de pagos."})
        s["payment"] = {"heading": "Cómo se paga", "steps": steps}

    # Diapositiva de plan de pagos
    for s in get("pagos"):
        s.update({"eyebrow": "Cómo pagas", "title": titulo, "highlightFirst": filas[0][1] in ("Abono inicial", "Anticipo")})
        if len(montos) == 1:
            op = next(iter(montos)); m = montos[op]
            s["columns"] = ["#", "Fecha" if pg.get("inicio") or "plan" in pg else "Cuándo", "Concepto", "%", "Valor"]
            s["rows"] = [[str(j + 1), w, c, pct_txt(p), cop(m[j])] for j, (w, c, p) in enumerate(filas)]
            s["total"] = ["", "", "Total", "100%", cop(finales[op])]
            s["numFrom"] = 3
            items = [f"{c}: {cop(m[j])} · {w}" for j, (w, c, p) in enumerate(filas)][:1]
            if len(filas) > 1:
                resto = m[1:]
                igual = len(set(resto)) == 1
                items.append(f"{len(resto)} pago{'s' if len(resto) > 1 else ''} {'de ' + cop(resto[0]) if igual else 'por ' + cop(sum(resto))}")
            s["aside"] = {"eyebrow": "Inversión total", "figure": cop(finales[op]), "unit": MONEDA,
                          "discount": info.get(op), "items": items}
        else:
            s["columns"] = ["#", "Fecha" if pg.get("inicio") or "plan" in pg else "Cuándo", "Concepto", "%"] + [nombres[o] for o in montos]
            s["rows"] = [[str(j + 1), w, c, pct_txt(p)] + [cop(montos[o][j]) for o in montos] for j, (w, c, p) in enumerate(filas)]
            s["total"] = ["", "", "Total", "100%"] + [cop(finales[o]) for o in montos]
            if pg.get("sobreTotal"):
                s["columns"] = s["columns"][:4] + ["Valor sobre el total"]
                s["rows"] = [r[:4] + [cop(sum(montos[o][j] for o in montos))] for j, r in enumerate(s["rows"])]
                s["total"] = s["total"][:4] + [cop(sum(finales[o] for o in montos))]
            s["numFrom"] = 3
        if pg.get("nota"): s["callout"] = {"eyebrow": "Ten en cuenta", "text": pg["nota"]}
        s.setdefault("tags", []).append(resumen if len(resumen) <= 40 else f"{len(filas)} pagos")

    # Cierre: forma de pago coherente con el plan
    for s in get("cierre"):
        rows = s.get("summary", [])
        k = next((i for i, (lab, _) in enumerate(rows) if "pago" in norm(lab) and "medio" not in norm(lab)), None)
        if k is None: rows.append(["Forma de pago", resumen])
        else:   # escrita a mano: se respeta, pero no puede contradecir el plan de pagos
            v = rows[k][1]
            texto = v.get("value", "") if isinstance(v, dict) else str(v)
            if not coincide(texto, filas, resumen):
                err(f"Cierre: la fila '{rows[k][0]}' dice «{texto}», pero la forma de pago de {origen} es «{resumen}». "
                    "Corrige una de las dos para que la propuesta no se contradiga.")
                return
        if not any("medio" in norm(lab) for lab, _ in rows):
            rows.append(["Medios de pago", MEDIOS_PAGO["resumen"]])

    # Medios de pago (siempre): cuentas, Nequi, llave Bre-B y el QR de la plantilla
    for s in get("medios"):
        s.update({"eyebrow": "Dónde pagas",
                  "title": "Paga desde la app de tu banco, sin complicaciones.",
                  "holder": MEDIOS_PAGO["titular"], "methods": MEDIOS_PAGO["medios"], "qr": MEDIOS_PAGO["qr"],
                  "qrKey": next((m["valor"] for m in MEDIOS_PAGO["medios"] if "Bre-B" in m["nombre"]), ""),
                  "note": ("Los pagos en dólares (USD) se reciben en la cuenta Bancolombia. " if MONEDA == "USD" else "") +
                          "Cada pago se hace por el valor del plan de pagos. Al recibirlo te enviamos la cuenta de cobro y la confirmación."})

    # Datos exactos para DeerSystems Partners: al aprobar desde el enlace, el plan de pagos llega tal cual.
    def plan_items(k):
        inv = (get("inversion") or [{}])[0].get("plans", [])
        return " · ".join((inv[k].get("items") or [])[:2]) if k < len(inv) else ""
    return {
        "moneda": MONEDA,
        "opciones": [{"id": op, "nombre": nombres.get(op, ""), "resumen": plan_items(k),
                      "precio": finales.get(op), "precioTexto": f"{cop(finales[op])} {MONEDA}" if op in finales else ""}
                     for k, op in enumerate(ids)],
        "pagos": [{"concepto": c, "cuando": w, "fecha": fechas[j] if j < len(fechas) else None, "porcentaje": p,
                   "valores": {op: m[j] for op, m in montos.items()}} for j, (w, c, p) in enumerate(filas)],
    }

def seo_html(m):
    from html import escape as e
    sd = m["seo"]; t, d = e(sd["titulo"]), e(sd["descripcion"])
    i = OG_IMAGE
    tags = [
        f"<title>{t}</title>",
        f'<meta name="description" content="{d}">',
        '<meta name="robots" content="noindex, nofollow">',
        '<meta name="author" content="DeerSystems">',
        '<meta property="og:type" content="website">',
        '<meta property="og:site_name" content="DeerSystems">',
        '<meta property="og:locale" content="es_CO">',
        f'<meta property="og:title" content="{t}">',
        f'<meta property="og:description" content="{d}">',
        f'<meta property="og:image" content="{i["url"]}">',
        f'<meta property="og:image:secure_url" content="{i["url"]}">',
        '<meta property="og:image:type" content="image/png">',
        f'<meta property="og:image:width" content="{i["w"]}">',
        f'<meta property="og:image:height" content="{i["h"]}">',
        f'<meta property="og:image:alt" content="{e(i["alt"])}">',
        '<meta name="twitter:card" content="summary_large_image">',
        f'<meta name="twitter:title" content="{t}">',
        f'<meta name="twitter:description" content="{d}">',
        f'<meta name="twitter:image" content="{i["url"]}">',
        f'<meta name="twitter:image:alt" content="{e(i["alt"])}">',
    ]
    if sd.get("url"):
        u = e(sd["url"])
        tags += [f'<meta property="og:url" content="{u}">', f'<link rel="canonical" href="{u}">']
    return "<!--SEO:INICIO — lo escribe generar_propuesta.py; no editar a mano-->\n" + "\n".join(tags) + "\n<!--SEO:FIN-->"

def variantes_ok(opciones, oid):
    return any(o["id"] == oid and o.get("variante") == "ai" for o in opciones)

# --------------------------------------------------------------------------
def main():
    if len(sys.argv) != 4:
        print(__doc__); sys.exit(2)
    contenido, plantilla, salida = map(pathlib.Path, sys.argv[1:])
    data, archivo = construir(json.loads(contenido.read_text(encoding="utf-8")))
    if ERR:
        print("✗ La propuesta NO se generó. Corrige contenido.json:\n")
        for e in ERR: print("  -", e)
        sys.exit(1)
    tpl = plantilla.read_text(encoding="utf-8")
    payload = json.dumps(data, ensure_ascii=False, indent=2).replace("</", "<\\/")
    out, n = re.subn(r'(<script type="application/json" id="propuesta">)(.*?)(</script>)',
                     lambda m: m.group(1) + "\n" + payload + "\n" + m.group(3), tpl, count=1, flags=re.S)
    if n != 1: print("✗ La plantilla no tiene el bloque de datos."); sys.exit(1)
    out, n = re.subn(r"<!--SEO:INICIO.*?<!--SEO:FIN-->", lambda m: seo_html(data["meta"]), out, count=1, flags=re.S)
    if n != 1: print("✗ La plantilla no tiene el bloque SEO."); sys.exit(1)
    salida.mkdir(parents=True, exist_ok=True)
    dest = salida / f"{archivo}.html"
    dest.write_text(out, encoding="utf-8")
    roles = " → ".join(s["menu"] for s in data["slides"])
    print(f"✓ {dest}\n  {len(data['slides'])} diapositivas: {roles}")

if __name__ == "__main__":
    main()
