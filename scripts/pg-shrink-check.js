// Picture Guide uploads are shrunk before they are saved (2026-12-02): an example
// photo over 3000px made Anthropic refuse every photo-check request on its sheet.
//   powershell -File scripts/browser-check.ps1 pg-shrink-check.js

function _psMake(w, h) {
    var c = document.createElement('canvas');
    c.width = w; c.height = h;
    var g = c.getContext('2d');
    g.fillStyle = '#c33'; g.fillRect(0, 0, w, h);
    return new Promise(function (res) { c.toBlob(function (b) { res(new File([b], 'IMG_1.png', { type: 'image/png' })); }, 'image/png'); });
}

t('a 4000x3000 phone photo goes up as 1200x900 JPEG', function () {
    return _psMake(4000, 3000).then(_pgShrinkPhoto).then(function (f) {
        return createImageBitmap(f).then(function (b) {
            if (b.width !== 1200 || b.height !== 900) return 'came out ' + b.width + 'x' + b.height;
            if (f.type !== 'image/jpeg') return 'type ' + f.type;
            return f.name === 'IMG_1.jpg' || 'name ' + f.name;
        });
    });
});

t('a photo already small goes as it is', function () {
    return _psMake(563, 563).then(function (f) {
        return _pgShrinkPhoto(f).then(function (g) { return g === f || 'it was re-encoded'; });
    });
});

t('a tall photo keeps its shape', function () {
    return _psMake(3024, 4032).then(_pgShrinkPhoto).then(function (f) {
        return createImageBitmap(f).then(function (b) { return (b.width === 900 && b.height === 1200) || 'came out ' + b.width + 'x' + b.height; });
    });
});
