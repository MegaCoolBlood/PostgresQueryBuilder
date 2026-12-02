import test from 'node:test';
import assert from 'node:assert/strict';
import { connectionThemeColorId, parseConnectionColor } from '../connectionColors';

test('parseConnectionColor accepts the offered colours in any case and nothing else', () => {
    assert.equal(parseConnectionColor('red'), 'red');
    assert.equal(parseConnectionColor(' Purple '), 'purple');
    for (const value of ['', 'none', 'magenta', '#ff0000', undefined, null, 3]) {
        assert.equal(parseConnectionColor(value), undefined, String(value));
    }
});

test('a connection colour is drawn with the theme chart colour of the same name', () => {
    assert.equal(connectionThemeColorId('green'), 'charts.green');
});
