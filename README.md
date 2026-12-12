# Kargo Tarayıcı

finaltest (Kargo Dağıtım) sitesini telefonda açan Android uygulaması.
Kargo etiketlerinin fotoğraflarını **telefonun içinde, internetsiz** okur (PaddleOCR PP-OCRv3, ONNX Runtime)
ve sonuçları siteye verir. Eşleştirme ve içe aktarma sitedeki ML Matcher ile yapılır.

- Galeriden toplu seçim veya seri kamera çekimi
- Yan/ters duran etiketleri kendisi döndürür
- APK her `main` güncellemesinde GitHub Actions ile derlenir:
  https://github.com/dakarmamorten-art/kargo-tarayici/releases/download/apk/KargoDagitim.apk

Site tarafındaki JS köprüsü: `window.KargoOCRNative.pickImages()`, `.camera()`, `.cancel()`, `.saveFile(ad, mime, içerik)`;
sonuçlar `window.KargoOCR_onStart(n)`, `KargoOCR_onResult(json, i, n)`, `KargoOCR_onDone(n)` ile gelir.

Modeller: PaddleOCR (Apache-2.0), RapidOCR ONNX dönüşümü.
