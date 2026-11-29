/**
 * SUIVI DE LA DYNAMIQUE SPATIO-TEMPORELLE DE L'EMAPE À DAOUKRO (2015, 2020, 2025)
 * Auteur : FADIGA MAHAMADOU BASCOT (CURAT / UFHB)
 * Pipeline unifié : Composites + Classification RF + Validation + Calculs dynamiques + Exports Web SIG
 */

// 1. ZONE D'ÉTUDE (Shapefile officiel Daoukro + Emprise englobante)
var shp_daoukro = ee.FeatureCollection('projects/curat-496014/assets/Vrai_Daoukro');
var zone_shp = shp_daoukro.geometry();
var bbox_shp = zone_shp.bounds();

Map.centerObject(shp_daoukro, 11);
Map.setOptions('HYBRID');

// 2. MASQUAGE DES NUAGES ET DES OMBRES (SCL pour 2020/2025, QA60 pour 2015)
function maskS2clouds(image) {
  var scl = image.select('SCL');
  var mask = scl.neq(3).and(scl.neq(8)).and(scl.neq(9)).and(scl.neq(10));
  return image.updateMask(mask).divide(10000);
}

function maskS2clouds_2015(image) {
  var qa = image.select('QA60');
  var cloudBitMask = 1 << 10;
  var cirrusBitMask = 1 << 11;
  var mask = qa.bitwiseAnd(cloudBitMask).eq(0)
    .and(qa.bitwiseAnd(cirrusBitMask).eq(0));
  return image.updateMask(mask).divide(10000);
}

// 3. CALCUL DES INDICES SPECTRAUX DISCRIMINANTS (NDVI, NDWI, BSI, BI)
function addIndices(img) {
  var ndvi = img.normalizedDifference(['B8', 'B4']).rename('NDVI');
  var ndwi = img.normalizedDifference(['B3', 'B8']).rename('NDWI');
  var bsi = img.expression(
    '((B11 + B4) - (B8 + B2)) / ((B11 + B4) + (B8 + B2))', {
      'B11': img.select('B11'), 'B4': img.select('B4'),
      'B8': img.select('B8'), 'B2': img.select('B2')
    }).rename('BSI');
  var bi = img.expression(
    'sqrt((B4*B4 + B3*B3 + B2*B2)/3)', {
      'B4': img.select('B4'), 'B3': img.select('B3'), 'B2': img.select('B2')
    }).rename('BI');
  return img.addBands([ndvi, ndwi, bsi, bi]);
}

var bands = ['B2','B3','B4','B8','B11','B12','NDVI','NDWI','BSI','BI'];

// 4. MOSAÏQUES COMPOSITES ANNUELLES (2015, 2020, 2025) — 100 % DU SHAPEFILE
function buildComposite(startDate, endDate, maskFn) {
  return ee.ImageCollection('COPERNICUS/S2_SR_HARMONIZED')
    .filterBounds(bbox_shp)
    .filterDate(startDate, endDate)
    .filter(ee.Filter.lt('CLOUDY_PIXEL_PERCENTAGE', 10))
    .map(maskFn)
    .map(addIndices)
    .median();
}

var s2_2015_full = buildComposite('2014-12-01', '2015-02-28', maskS2clouds_2015);
var s2_2020_full = buildComposite('2019-12-01', '2020-02-28', maskS2clouds);
var s2_2025_full = buildComposite('2024-12-01', '2025-02-28', maskS2clouds);

var s2_2015 = s2_2015_full.clip(zone_shp);
var s2_2020 = s2_2020_full.clip(zone_shp);
var s2_2025 = s2_2025_full.clip(zone_shp);

var visRGB = {bands: ['B4', 'B3', 'B2'], min: 0.02, max: 0.25, gamma: 1.2};
var contourShp = ee.Image().byte().paint({featureCollection: shp_daoukro, color: 1, width: 2});

Map.addLayer(s2_2025.select(bands), visRGB, 'Composite 2025 (SHP)');
Map.addLayer(s2_2020.select(bands), visRGB, 'Composite 2020 (SHP)', false);
Map.addLayer(s2_2015.select(bands), visRGB, 'Composite 2015 (SHP)', false);
Map.addLayer(contourShp, {palette: ['yellow']}, 'Limite SHP Daoukro');

// 5. EXPORTS DES COMPOSITES (ÉTAPE 1)
[
  {img: s2_2015, year: '2015'},
  {img: s2_2020, year: '2020'},
  {img: s2_2025, year: '2025'}
].forEach(function(item) {
  Export.image.toDrive({
    image: item.img.select(bands).toFloat(),
    description: 'Daoukro_S2_' + item.year + '_Composite_SHP',
    folder: 'EMAPE_Daoukro',
    region: zone_shp,
    scale: 10,
    crs: 'EPSG:32630',
    maxPixels: 1e9,
    fileFormat: 'GeoTIFF'
  });
});

// 6. IMPORT DES POINTS D'ENTRAÎNEMENT / TERRAIN (ÉTAPE 2)
// var training_pts = ee.FeatureCollection('projects/curat-496014/assets/points_photointerpretation');
// Nomenclature : 1 = EMAPE | 2 = Forêt | 3 = Sol nu / Cult. | 4 = Eau | 5 = Savane

// 7. CLASSIFICATION SUPERVISÉE RANDOM FOREST (2015, 2020, 2025)
var training_2025 = s2_2025.select(bands).sampleRegions({
  collection: training_pts, properties: ['landcover'], scale: 10
});
var classifier_2025 = ee.Classifier.smileRandomForest(100).train({
  features: training_2025, classProperty: 'landcover', inputProperties: bands
});

var classified_2015 = s2_2015.select(bands).classify(classifier_2025).rename('classification');
var classified_2020 = s2_2020.select(bands).classify(classifier_2025).rename('classification');
var classified_2025 = s2_2025.select(bands).classify(classifier_2025).rename('classification');

var palette = ['#FF0000', '#006400', '#D2B48C', '#0000FF', '#9ACD32'];
Map.addLayer(classified_2015, {min: 1, max: 5, palette: palette}, 'Classification 2015', false);
Map.addLayer(classified_2020, {min: 1, max: 5, palette: palette}, 'Classification 2020', false);
Map.addLayer(classified_2025, {min: 1, max: 5, palette: palette}, 'Classification 2025');

// 8. VALIDATION CROISÉE STRATIFIÉE 70/30
var classValues = [1, 2, 3, 4, 5];
var samplesStratified = ee.FeatureCollection(classValues.map(function(v) {
  var feats = training_pts.filter(ee.Filter.eq('landcover', v)).randomColumn('random', 42);
  var train = feats.filter(ee.Filter.lte('random', 0.7)).map(function(f) { return f.set('split', 'train'); });
  var test  = feats.filter(ee.Filter.gt('random', 0.7)).map(function(f) { return f.set('split', 'test'); });
  return train.merge(test);
})).flatten();

var extract_val = s2_2025.select(bands).sampleRegions({
  collection: samplesStratified, properties: ['landcover', 'split'], scale: 10
});
var train_val = extract_val.filter(ee.Filter.eq('split', 'train'));
var test_val  = extract_val.filter(ee.Filter.eq('split', 'test'));

var classifier_val = ee.Classifier.smileRandomForest(100).train({
  features: train_val, classProperty: 'landcover', inputProperties: bands
});
var cm = test_val.classify(classifier_val, 'predicted').errorMatrix('landcover', 'predicted');

// 9. ZONES D'INCERTITUDE & POINTS DE CONTRÔLE TERRAIN
var proba = s2_2025.select(bands).classify(classifier_2025, 'probability');
var maxProba = proba.reduce(ee.Reducer.max());
var incertain = maxProba.lt(0.60).selfMask();

var pointsIncertains = incertain.reduceToVectors({
  geometry: zone_shp, scale: 10, geometryType: 'centroid',
  labelProperty: 'incertain', maxPixels: 1e9
}).map(function(f) {
  var c = f.geometry().coordinates();
  return f.set({longitude: c.get(0), latitude: c.get(1)});
});

// 10. CALCULS DYNAMIQUES COMPLETS
var areaHa = ee.Image.pixelArea().divide(10000);

function getClassArea(img, code) {
  var res = areaHa.updateMask(img.eq(code)).reduceRegion({
    reducer: ee.Reducer.sum(),
    geometry: zone_shp,
    scale: 10,
    maxPixels: 1e9,
    bestEffort: true
  });
  return ee.Number(res.values().get(0));
}

var emape2015 = getClassArea(classified_2015, 1);
var emape2020 = getClassArea(classified_2020, 1);
var emape2025 = getClassArea(classified_2025, 1);

var tauxExpansionGlobal = emape2025.subtract(emape2015).divide(emape2015).multiply(100);
var tg_2015_2025 = emape2025.divide(emape2015).pow(1 / 10).subtract(1).multiply(100);

var perteForetEmapeMask = classified_2015.eq(2).and(classified_2025.eq(1));
var pertesForetEmape = ee.Number(
  areaHa.updateMask(perteForetEmapeMask).reduceRegion({
    reducer: ee.Reducer.sum(), geometry: zone_shp, scale: 10, maxPixels: 1e9, bestEffort: true
  }).values().get(0)
);

var hydro = ee.FeatureCollection('WWF/HydroSHEDS/v1/FreeFlowingRivers').filterBounds(zone_shp);
var buffer500 = hydro.map(function(f) { return f.buffer(500); });
var empietementBuffer = ee.Number(
  areaHa.updateMask(classified_2025.eq(1)).clip(buffer500).reduceRegion({
    reducer: ee.Reducer.sum(), geometry: zone_shp, scale: 10, maxPixels: 1e9, bestEffort: true
  }).values().get(0)
);

// 11. EXPORTS RASTERS & VECTEURS
[
  {img: classified_2015, name: 'Daoukro_Classified_2015_SHP'},
  {img: classified_2020, name: 'Daoukro_Classified_2020_SHP'},
  {img: classified_2025, name: 'Daoukro_Classified_2025_SHP'}
].forEach(function(item) {
  Export.image.toDrive({
    image: item.img.toByte(),
    description: item.name,
    folder: 'EMAPE_Daoukro',
    region: zone_shp,
    scale: 10,
    crs: 'EPSG:32630',
    maxPixels: 1e9,
    fileFormat: 'GeoTIFF'
  });
});

Export.table.toDrive({
  collection: extract_val,
  description: 'Echantillons_Daoukro_2025',
  folder: 'EMAPE_Daoukro',
  fileFormat: 'CSV',
  selectors: bands.concat(['landcover', 'split'])
});

Export.table.toDrive({
  collection: pointsIncertains,
  description: 'Points_Incertains_Terrain',
  folder: 'EMAPE_Daoukro',
  fileFormat: 'CSV',
  selectors: ['longitude', 'latitude', 'incertain']
});

// 12. EXPORT JSON & GEOJSON DYNAMIQUES POUR LE WEB SIG
var statsJSON = ee.Feature(null, {
  surface_emape_2015_ha: emape2015.multiply(10).round().divide(10),
  surface_emape_2020_ha: emape2020.multiply(10).round().divide(10),
  surface_emape_ha:      emape2025.multiply(10).round().divide(10),
  taux_expansion_pct:    tauxExpansionGlobal.multiply(10).round().divide(10),
  tg_annuel_pct:         tg_2015_2025.multiply(10).round().divide(10),
  pertes_foret_ha:       pertesForetEmape.multiply(10).round().divide(10),
  empietement_buffer_ha: empietementBuffer.multiply(10).round().divide(10),
  pg_pct:                cm.accuracy().multiply(10000).round().divide(100),
  kappa:                 cm.kappa().multiply(1000).round().divide(1000),
  date_maj:              ee.Date(Date.now()).format('YYYY-MM-dd')
});

Export.table.toDrive({
  collection: ee.FeatureCollection([statsJSON]),
  description: 'Stats_WebSIG',
  folder: 'EMAPE_Daoukro',
  fileFormat: 'JSON'
});

var emapeVectors = classified_2025.eq(1).selfMask().reduceToVectors({
  geometry: zone_shp,
  scale: 20,
  geometryType: 'centroid',
  eightConnected: true,
  maxPixels: 1e9
}).map(function(f) {
  var surfaceEstimee = ee.Number(f.get('count')).multiply(400).divide(10000);
  return f.set({
    nom: 'Site EMAPE détecté (Satellite)',
    surface_ha: surfaceEstimee.multiply(10).round().divide(10),
    statut: 'Actif'
  });
}).filter(ee.Filter.gte('surface_ha', 2));

Export.table.toDrive({
  collection: emapeVectors,
  description: 'Sites_WebSIG',
  folder: 'EMAPE_Daoukro',
  fileFormat: 'GeoJSON'
});
