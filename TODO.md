# TODO

## Sorgu sonuçları (result grid)

- [ ] Hücre kopyalarken kolon başlıkları gelsin mi gelmesin mi, kullanıcı seçebilmeli.
  Şu an kod kendisi karar veriyor: tek hücrede başlık yok, birden fazla hücrede var
  (`viewer/web/src/DataTable.tsx`).

- [ ] Sorgu sonuçlarını filtreleyebilme. Kullanıcı sadece ilgilendiği satırları görebilmeli.
  Sıralama zaten var (kolon başlığına tıklayınca), pivot'ta da sıralama ve filtre var.
  Eksik olan düz grid'de filtre.

- [ ] Sonuçları dosya olarak Excel'e ve Google Spreadsheet'e aktarabilme. Excel'e
  yapıştırma kolon genişlikleriyle birlikte çalışıyor zaten, eksik olan export.

- [x] Transpose. Satır adedi az olan sonuçlarda satırlar arasındaki fark daha kolay görülüyor.

## Gezinme

- [ ] Tablolar ve DB objeleri için "quick open" (VS Code'daki Ctrl+P gibi bir şey).

## Backend

- [ ] Server side cache. DB objeleri çok sık değişmiyor. Önce basit bir last modified
  timestamp kontrolüyle (`modify_date`) bir cache kurulabilir.

## Script üretimi

- [ ] Manifest şeması: hangi objelerin ve hangi verinin script'leneceğini bir dosyada
  tutmak. Arkasından `ObjectFilter` için include-list modu ve CLI'da `--manifest`.

## Performans (denenmemiş fikirler)

- [ ] Açılan tablonun kolon metadata'sını istemcide cache'lemek. Aynı tabloya dönünce
  istek atılmasın.

- [ ] SQL editörünü kullanıcının boyutlandırabilmesi.
