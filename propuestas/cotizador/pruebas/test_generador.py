"""
Pruebas del generador de propuestas (Cotizador 2026).

    python3 -m unittest discover -s propuestas/cotizador/pruebas

- Los ejemplos de antes (dermapau, empaquetados, pactia) deben generar exactamente lo mismo que
  pruebas/esperado/*.json. Si un cambio al generador los altera a propósito, regenera esos archivos y
  revisa el diff.
- El pago único y la forma de pago escrita a mano no deben contradecirse con el 50/50 por defecto.
"""
import copy, importlib.util, json, pathlib, unittest

AQUI = pathlib.Path(__file__).resolve().parent
COTIZADOR = AQUI.parent
EJEMPLOS = COTIZADOR / "ejemplos"


def generar(contenido):
    """Carga el generador desde cero (usa variables globales) y arma la propuesta. Devuelve (datos, errores)."""
    spec = importlib.util.spec_from_file_location("generar_propuesta", COTIZADOR / "generar_propuesta.py")
    g = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(g)
    data, archivo = g.construir(copy.deepcopy(contenido))
    return {"archivo": archivo, "data": data}, list(g.ERR)


def ejemplo(nombre):
    return json.loads((EJEMPLOS / f"{nombre}.json").read_text(encoding="utf-8"))


def slide(data, role):
    return next((s for s in data["data"]["slides"] if s.get("role") == role), None)


def fila_pago(data):
    filas = [r for r in slide(data, "cierre")["summary"] if "pago" in r[0].lower() and "medio" not in r[0].lower()]
    return filas


class EjemplosAnteriores(unittest.TestCase):
    """Las propuestas que ya existían generan igual que antes del pago único."""

    def test_salida_sin_cambios(self):
        for nombre in ("dermapau_fases_pago_sobre_total", "empaquetados_descuento_y_pagos", "pactia"):
            with self.subTest(nombre):
                salida, errores = generar(ejemplo(nombre))
                self.assertEqual(errores, [])
                esperado = json.loads((AQUI / "esperado" / f"{nombre}.json").read_text(encoding="utf-8"))
                self.assertEqual(salida, esperado)


class PagoUnico(unittest.TestCase):
    def setUp(self):
        self.contenido = ejemplo("pago_unico")
        self.salida, self.errores = generar(self.contenido)

    def test_genera_sin_errores(self):
        self.assertEqual(self.errores, [])

    def test_cierre_sin_50_50(self):
        filas = fila_pago(self.salida)
        self.assertEqual(filas, [["Forma de pago", "Pago único · viernes 11 de diciembre"]])
        textos = json.dumps(slide(self.salida, "cierre")["summary"], ensure_ascii=False)
        self.assertNotIn("50%", textos)

    def test_aprobacion_un_solo_pago_por_el_precio_final(self):
        ap = self.salida["data"]["meta"]["aprobacion"]
        self.assertEqual(len(ap["pagos"]), 1)
        pago = ap["pagos"][0]
        # $400.000 menos el descuento de $40.000
        self.assertEqual(pago["valores"], {"_": 360000})
        self.assertEqual(pago["porcentaje"], 100)
        self.assertEqual(pago["fecha"], "2026-12-11")
        self.assertEqual(pago["concepto"], "Pago único")

    def test_sin_diapositiva_plan_de_pagos(self):
        roles = [s["role"] for s in self.salida["data"]["slides"]]
        self.assertNotIn("pagos", roles)
        self.assertIn("medios", roles)

    def test_tarjeta_como_se_paga(self):
        steps = slide(self.salida, "inversion")["payment"]["steps"]
        self.assertEqual(steps, [{"value": "100%", "label": "viernes 11 de diciembre", "text": "Pago único de $360.000 COP."}])

    def test_por_cuotas_tambien_vale(self):
        c = copy.deepcopy(self.contenido)
        c["meta"]["pagos"] = {"abono": 0, "cuotas": 1, "inicio": "2026-12-11"}
        salida, errores = generar(c)
        self.assertEqual(errores, [])
        self.assertEqual(fila_pago(salida), [["Forma de pago", "Pago único · viernes 11 de diciembre"]])
        pagos = salida["data"]["meta"]["aprobacion"]["pagos"]
        self.assertEqual([(p["fecha"], p["valores"]) for p in pagos], [("2026-12-11", {"_": 360000})])
        self.assertNotIn("pagos", [s["role"] for s in salida["data"]["slides"]])

    def test_con_cuando_en_vez_de_fecha(self):
        c = copy.deepcopy(self.contenido)
        c["meta"]["pagos"] = {"plan": [{"concepto": "Pago único", "porcentaje": 100, "cuando": "Al entregar"}]}
        salida, errores = generar(c)
        self.assertEqual(errores, [])
        self.assertEqual(fila_pago(salida), [["Forma de pago", "Pago único · Al entregar"]])

    def test_los_porcentajes_deben_sumar_100(self):
        c = copy.deepcopy(self.contenido)
        c["meta"]["pagos"]["plan"][0]["porcentaje"] = 90
        _, errores = generar(c)
        self.assertTrue(any("sumar 100%" in e for e in errores), errores)

    def test_fila_escrita_a_mano_se_respeta(self):
        c = copy.deepcopy(self.contenido)
        c["slides"][-1]["summary"].append(["Forma de pago", "Un solo pago el 11 de diciembre"])
        salida, errores = generar(c)
        self.assertEqual(errores, [])
        self.assertEqual(fila_pago(salida), [["Forma de pago", "Un solo pago el 11 de diciembre"]])

    def test_fila_que_contradice_el_plan_falla(self):
        c = copy.deepcopy(self.contenido)
        c["slides"][-1]["summary"].append(["Forma de pago", "50% anticipo · 50% contra entrega"])
        _, errores = generar(c)
        self.assertTrue(any("Forma de pago" in e and "meta.pagos" in e for e in errores), errores)


class FormaDePagoEscritaEnLaInversion(unittest.TestCase):
    """Sin meta.pagos, inversion.payment es el plan de pagos real."""

    def setUp(self):
        self.contenido = ejemplo("pago_unico")
        del self.contenido["meta"]["pagos"]
        inv = next(s for s in self.contenido["slides"] if s["role"] == "inversion")
        inv["payment"] = {"heading": "Cómo se paga",
                          "steps": [{"value": "100%", "label": "el viernes 11 de diciembre", "text": "Pago único por transferencia."}]}

    def test_cierre_y_aprobacion_siguen_la_inversion(self):
        salida, errores = generar(self.contenido)
        self.assertEqual(errores, [])
        self.assertEqual(fila_pago(salida), [["Forma de pago", "100% el viernes 11 de diciembre"]])
        pagos = salida["data"]["meta"]["aprobacion"]["pagos"]
        self.assertEqual(len(pagos), 1)
        self.assertEqual(pagos[0]["valores"], {"_": 360000})
        # La tarjeta escrita a mano no se toca
        self.assertEqual(slide(salida, "inversion")["payment"]["steps"][0]["label"], "el viernes 11 de diciembre")

    def test_dos_pagos_escritos_a_mano(self):
        inv = next(s for s in self.contenido["slides"] if s["role"] == "inversion")
        inv["payment"]["steps"] = [{"value": "60%", "label": "Al aprobar", "text": "Para arrancar."},
                                   {"value": "40%", "label": "Al entregar", "text": "Contra entrega."}]
        salida, errores = generar(self.contenido)
        self.assertEqual(errores, [])
        self.assertEqual(fila_pago(salida), [["Forma de pago", "60% Al aprobar · 40% Al entregar"]])
        self.assertEqual([p["valores"]["_"] for p in salida["data"]["meta"]["aprobacion"]["pagos"]], [216000, 144000])

    def test_cierre_que_contradice_la_inversion_falla(self):
        self.contenido["slides"][-1]["summary"].append(["Forma de pago", "50% anticipo · 50% contra entrega"])
        _, errores = generar(self.contenido)
        self.assertTrue(any("inversion.payment" in e for e in errores), errores)


class CincuentaCincuentaPorDefecto(unittest.TestCase):
    """Sin meta.pagos ni inversion.payment, sigue el 50/50."""

    def test_50_50(self):
        c = ejemplo("pago_unico")
        del c["meta"]["pagos"]
        salida, errores = generar(c)
        self.assertEqual(errores, [])
        self.assertEqual(fila_pago(salida), [["Forma de pago", "50% anticipo · 50% contra entrega"]])
        pagos = salida["data"]["meta"]["aprobacion"]["pagos"]
        self.assertEqual([p["valores"]["_"] for p in pagos], [180000, 180000])

    def test_cierre_que_dice_pago_unico_con_50_50_falla(self):
        c = ejemplo("pago_unico")
        del c["meta"]["pagos"]
        c["slides"][-1]["summary"].append(["Forma de pago", "Pago único al aprobar"])
        _, errores = generar(c)
        self.assertTrue(any("50/50 por defecto" in e for e in errores), errores)


if __name__ == "__main__":
    unittest.main()
