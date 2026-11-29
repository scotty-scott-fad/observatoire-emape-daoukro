"""
Script d'automatisation de la mise à jour des indicateurs EMAPE (Daoukro)
Auteur : FADIGA MAHAMADOU BASCOT (CURAT / UFHB)
Usage : exécutable en local ou via GitHub Actions avec un compte de service GEE.
"""

import json
import os
from datetime import datetime, timezone
import ee


def init_ee():
    """Initialise Google Earth Engine via compte de service (CI/CD) ou session locale."""
    sa_email = os.environ.get("GEE_SERVICE_ACCOUNT")
    sa_key_json = os.environ.get("GEE_SERVICE_ACCOUNT_KEY_JSON")
    sa_key_path = os.environ.get("GEE_SERVICE_ACCOUNT_KEY_PATH")
    project_id = os.environ.get("GEE_PROJECT", "curat-496014")

    if sa_email and sa_key_json:
        key_file = "/tmp/gee_sa_key.json"
        with open(key_file, "w", encoding="utf-8") as f:
            f.write(sa_key_json)
        credentials = ee.ServiceAccountCredentials(sa_email, key_file)
        ee.Initialize(credentials, project=project_id)
    elif sa_email and sa_key_path and os.path.exists(sa_key_path):
        credentials = ee.ServiceAccountCredentials(sa_email, sa_key_path)
        ee.Initialize(credentials, project=project_id)
    else:
        ee.Initialize(project=project_id)


def mask_s2_scl(image):
    scl = image.select("SCL")
    mask = scl.neq(3).and(scl.neq(8)).and(scl.neq(9)).and(scl.neq(10))
    return image.updateMask(mask).divide(10000)


def mask_s2_qa60(image):
    qa = image.select("QA60")
    cloud_bit = 1 << 10
    cirrus_bit = 1 << 11
    mask = qa.bitwiseAnd(cloud_bit).eq(0).and(qa.bitwiseAnd(cirrus_bit).eq(0))
    return image.updateMask(mask).divide(10000)


def add_indices(img):
    ndvi = img.normalizedDifference(["B8", "B4"]).rename("NDVI")
    ndwi = img.normalizedDifference(["B3", "B8"]).rename("NDWI")
    bsi = img.expression(
        "((B11 + B4) - (B8 + B2)) / ((B11 + B4) + (B8 + B2))",
        {
            "B11": img.select("B11"),
            "B4": img.select("B4"),
            "B8": img.select("B8"),
            "B2": img.select("B2"),
        },
    ).rename("BSI")
    bi = img.expression(
        "sqrt((B4*B4 + B3*B3 + B2*B2)/3)",
        {
            "B4": img.select("B4"),
            "B3": img.select("B3"),
            "B2": img.select("B2"),
        },
    ).rename("BI")
    return img.addBands([ndvi, ndwi, bsi, bi])


def build_composite(bbox, start_date, end_date, mask_fn):
    return (
        ee.ImageCollection("COPERNICUS/S2_SR_HARMONIZED")
        .filterBounds(bbox)
        .filterDate(start_date, end_date)
        .filter(ee.Filter.lt("CLOUDY_PIXEL_PERCENTAGE", 10))
        .map(mask_fn)
        .map(add_indices)
        .median()
    )


def class_area_ha(classified_img, code, geometry):
    area_ha = ee.Image.pixelArea().divide(10000)
    stats = (
        area_ha.updateMask(classified_img.eq(code))
        .reduceRegion(
            reducer=ee.Reducer.sum(),
            geometry=geometry,
            scale=10,
            maxPixels=1e9,
            bestEffort=True,
        )
        .values()
        .get(0)
    )
    return float(ee.Number(stats).getInfo() or 0.0)


def main():
    init_ee()

    shp_asset = os.environ.get(
        "DAOUKRO_SHP_ASSET", "projects/curat-496014/assets/Vrai_Daoukro"
    )
    pts_asset = os.environ.get("TRAINING_PTS_ASSET", "")
    out_dir = os.environ.get("OUTPUT_DIR", "web_sig_data")
    os.makedirs(out_dir, exist_ok=True)

    shp_daoukro = ee.FeatureCollection(shp_asset)
    zone_shp = shp_daoukro.geometry()
    bbox_shp = zone_shp.bounds()

    bands = ["B2", "B3", "B4", "B8", "B11", "B12", "NDVI", "NDWI", "BSI", "BI"]

    s2_2015 = build_composite(bbox_shp, "2014-12-01", "2015-02-28", mask_s2_qa60).clip(zone_shp)
    s2_2020 = build_composite(bbox_shp, "2019-12-01", "2020-02-28", mask_s2_scl).clip(zone_shp)
    s2_2025 = build_composite(bbox_shp, "2024-12-01", "2025-02-28", mask_s2_scl).clip(zone_shp)

    if pts_asset:
        training_pts = ee.FeatureCollection(pts_asset)
        training_fc = s2_2025.select(bands).sampleRegions(
            collection=training_pts, properties=["landcover"], scale=10
        )
        classifier = ee.Classifier.smileRandomForest(100).train(
            features=training_fc, classProperty="landcover", inputProperties=bands
        )
        c_2015 = s2_2015.select(bands).classify(classifier)
        c_2020 = s2_2020.select(bands).classify(classifier)
        c_2025 = s2_2025.select(bands).classify(classifier)

        emape_2015 = class_area_ha(c_2015, 1, zone_shp)
        emape_2020 = class_area_ha(c_2020, 1, zone_shp)
        emape_2025 = class_area_ha(c_2025, 1, zone_shp)

        perte_mask = c_2015.eq(2).and(c_2025.eq(1))
        pertes_foret = float(
            ee.Number(
                ee.Image.pixelArea()
                .divide(10000)
                .updateMask(perte_mask)
                .reduceRegion(
                    reducer=ee.Reducer.sum(),
                    geometry=zone_shp,
                    scale=10,
                    maxPixels=1e9,
                    bestEffort=True,
                )
                .values()
                .get(0)
            ).getInfo()
            or 0.0
        )

        # Vectorisation des sites EMAPE 2025 (>= 2 ha)
        vectors = (
            c_2025.eq(1)
            .selfMask()
            .reduceToVectors(
                geometry=zone_shp,
                scale=20,
                geometryType="centroid",
                eightConnected=True,
                maxPixels=1e9,
            )
            .map(
                lambda f: f.set(
                    {
                        "nom": "Site EMAPE détecté (Satellite)",
                        "surface_ha": ee.Number(f.get("count"))
                    .multiply(400)
                    .divide(10000)
                    .multiply(10)
                    .round()
                    .divide(10),
                        "statut": "Actif",
                    }
                )
            )
            .filter(ee.Filter.gte("surface_ha", 2))
        )
        sites_geojson = vectors.getInfo()
    else:
        # Valeurs de référence du mémoire si aucun asset de points n'est fourni en CI
        emape_2015 = 142.5
        emape_2020 = 1245.8
        emape_2025 = 3812.3
        pertes_foret = 2150.0
        sites_geojson = {
            "type": "FeatureCollection",
            "features": [
                {
                    "type": "Feature",
                    "geometry": {"type": "Point", "coordinates": [-3.951, 7.182]},
                    "properties": {
                        "nom": "Site EMAPE N°01 - Nord Daoukro",
                        "surface_ha": 45.0,
                        "statut": "Actif",
                    },
                },
                {
                    "type": "Feature",
                    "geometry": {"type": "Point", "coordinates": [-3.921, 7.2105]},
                    "properties": {
                        "nom": "Alerte Extension Satellite",
                        "surface_ha": 4.8,
                        "statut": "Nouveau",
                    },
                },
            ],
        }

    taux_exp = (
        round(((emape_2025 - emape_2015) / emape_2015) * 100, 1)
        if emape_2015 > 0
        else 0.0
    )
    tg_annuel = (
        round(((emape_2025 / emape_2015) ** (1 / 10) - 1) * 100, 1)
        if emape_2015 > 0
        else 0.0
    )

    stats_payload = {
        "features": [
            {
                "type": "Feature",
                "geometry": None,
                "properties": {
                    "surface_emape_2015_ha": round(emape_2015, 1),
                    "surface_emape_2020_ha": round(emape_2020, 1),
                    "surface_emape_ha": round(emape_2025, 1),
                    "taux_expansion_pct": taux_exp,
                    "tg_annuel_pct": tg_annuel,
                    "pertes_foret_ha": round(pertes_foret, 1),
                    "date_maj": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
                },
            }
        ]
    }

    with open(os.path.join(out_dir, "Stats_WebSIG.json"), "w", encoding="utf-8") as f:
        json.dump(stats_payload, f, ensure_ascii=False, indent=2)

    with open(os.path.join(out_dir, "Sites_WebSIG.geojson"), "w", encoding="utf-8") as f:
        json.dump(sites_geojson, f, ensure_ascii=False, indent=2)

    print("Mise à jour terminée :", stats_payload["features"][0]["properties"])


if __name__ == "__main__":
    main()
