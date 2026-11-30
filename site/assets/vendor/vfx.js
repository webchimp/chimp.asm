var ge=`
precision highp float;
in vec3 position;
void main() {
    gl_Position = vec4(position, 1.0);
}
`,Ft=`
precision highp float;
attribute vec3 position;
void main() {
    gl_Position = vec4(position, 1.0);
}
`,et=`
precision highp float;
uniform vec2 offset;
uniform vec2 resolution;
uniform sampler2D src;
out vec4 outColor;
void main() {
    vec2 uv = (gl_FragCoord.xy - offset) / resolution;
    if (uv.x < 0. || uv.x > 1. || uv.y < 0. || uv.y > 1.) {
        discard;
    }
    outColor = texture(src, uv);
}
`,M=`precision highp float;
uniform vec2 resolution;
uniform vec2 offset;
uniform float time;
uniform bool autoCrop;
uniform sampler2D src;
out vec4 outColor;
`,I=`vec4 readTex(sampler2D tex, vec2 uv) {
    if (autoCrop && (uv.x < 0. || uv.x > 1. || uv.y < 0. || uv.y > 1.)) {
        return vec4(0);
    }
    return texture(tex, uv);
}`,se={none:et,uvGradient:`
    ${M}
    ${I}

    void main() {
        vec2 uv = (gl_FragCoord.xy - offset) / resolution;
        outColor = vec4(uv, sin(time) * .5 + .5, 1);

        vec4 img = readTex(src, uv);
        outColor *= smoothstep(0., 1., img.a);
    }
    `,rainbow:`
    ${M}
    ${I}

    vec3 hsv2rgb(vec3 c) {
        vec4 K = vec4(1.0, 2.0 / 3.0, 1.0 / 3.0, 3.0);
        vec3 p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);
        return c.z * mix(K.xxx, clamp(p - K.xxx, 0.0, 1.0), c.y);
    }

    vec3 rgb2hsv(vec3 c) {
        vec4 K = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
        vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
        vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));

        float d = q.x - min(q.w, q.y);
        float e = 1.0e-10;
        return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
    }

    vec3 hueShift(vec3 rgb, float t) {
        vec3 hsv = rgb2hsv(rgb);
        hsv.x = fract(hsv.x + t);
        return hsv2rgb(hsv);
    }

    void main() {
        vec2 uv = (gl_FragCoord.xy - offset) / resolution;
        vec2 uv2 = uv;
        uv2.x *= resolution.x / resolution.y;

        float x = (uv2.x - uv2.y) - fract(time);

        vec4 img = readTex(src, uv);
        float gray = length(img.rgb);

        img.rgb = vec3(hueShift(vec3(1,0,0), x) * gray);

        outColor = img;
    }
    `,glitch:`
    ${M}
    ${I}

    float nn(float y, float t) {
        float n = (
            sin(y * .07 + t * 8. + sin(y * .5 + t * 10.)) +
            sin(y * .7 + t * 2. + sin(y * .3 + t * 8.)) * .7 +
            sin(y * 1.1 + t * 2.8) * .4
        );

        n += sin(y * 124. + t * 100.7) * sin(y * 877. - t * 38.8) * .3;

        return n;
    }

    void main (void) {
        vec2 uv = (gl_FragCoord.xy - offset) / resolution;
        vec4 color = readTex(src, uv);

        float t = mod(time, 3.14 * 10.);

        // Seed value
        float v = fract(sin(t * 2.) * 700.);

        if (abs(nn(uv.y, t)) < 1.2) {
            v *= 0.01;
        }

        // Prepare for chromatic Abbreveation
        vec2 focus = vec2(0.5);
        float d = v * 0.6;
        vec2 ruv = focus + (uv - focus) * (1. - d);
        vec2 guv = focus + (uv - focus) * (1. - 2. * d);
        vec2 buv = focus + (uv - focus) * (1. - 3. * d);

        // Random Glitch
        if (v > 0.1) {
            // Randomize y
            float y = floor(uv.y * 13. * sin(35. * t)) + 1.;
            if (sin(36. * y * v) > 0.9) {
                ruv.x = uv.x + sin(76. * y) * 0.1;
                guv.x = uv.x + sin(34. * y) * 0.1;
                buv.x = uv.x + sin(59. * y) * 0.1;
            }

            // RGB Shift
            v = pow(v * 1.5, 2.) * 0.15;
            color.rgb *= 0.3;
            color.r += readTex(src, vec2(uv.x + sin(t * 123.45) * v, uv.y)).r;
            color.g += readTex(src, vec2(uv.x + sin(t * 157.67) * v, uv.y)).g;
            color.b += readTex(src, vec2(uv.x + sin(t * 143.67) * v, uv.y)).b;
        }

        // Compose Chromatic Abbreveation
        if (abs(nn(uv.y, t)) > 1.1) {
            color.r = color.r * 0.5 + color.r * texture(src, ruv).r;
            color.g = color.g * 0.5 + color.g * texture(src, guv).g;
            color.b = color.b * 0.5 + color.b * texture(src, buv).b;
            color *= 2.;
        }

        outColor = color;
        outColor.a = smoothstep(0.0, 0.8, max(color.r, max(color.g, color.b)));
    }
    `,pixelate:`
    ${M}
    ${I}

    void main (void) {
        vec2 uv = (gl_FragCoord.xy - offset) / resolution;

        float b = sin(time * 2.) * 32. + 48.;
        uv = floor(uv * b) / b;
        outColor = readTex(src, uv);
    }
    `,rgbGlitch:`
    ${M}
    ${I}

    float random(vec2 st) {
        return fract(sin(dot(st, vec2(948.,824.))) * 30284.);
    }

    void main (void) {
        vec2 uv = (gl_FragCoord.xy - offset) / resolution;
        vec2 uvr = uv, uvg = uv, uvb = uv;

        float tt = mod(time, 17.);

        if (fract(tt * 0.73) > .8 || fract(tt * 0.91) > .8) {
            float t = floor(tt * 11.);

            float n = random(vec2(t, floor(uv.y * 17.7)));
            if (n > .7) {
                uvr.x += random(vec2(t, 1.)) * .1 - 0.05;
                uvg.x += random(vec2(t, 2.)) * .1 - 0.05;
                uvb.x += random(vec2(t, 3.)) * .1 - 0.05;
            }

            float ny = random(vec2(t * 17. + floor(uv * 19.7)));
            if (ny > .7) {
                uvr.x += random(vec2(t, 4.)) * .1 - 0.05;
                uvg.x += random(vec2(t, 5.)) * .1 - 0.05;
                uvb.x += random(vec2(t, 6.)) * .1 - 0.05;
            }
        }

        vec4 cr = readTex(src, uvr);
        vec4 cg = readTex(src, uvg);
        vec4 cb = readTex(src, uvb);

        outColor = vec4(
            cr.r,
            cg.g,
            cb.b,
            step(.1, cr.a + cg.a + cb.a)
        );
    }
    `,rgbShift:`
    ${M}
    ${I}

    float nn(float y, float t) {
        float n = (
            sin(y * .07 + t * 8. + sin(y * .5 + t * 10.)) +
            sin(y * .7 + t * 2. + sin(y * .3 + t * 8.)) * .7 +
            sin(y * 1.1 + t * 2.8) * .4
        );

        n += sin(y * 124. + t * 100.7) * sin(y * 877. - t * 38.8) * .3;

        return n;
    }

    float step2(float t, vec2 uv) {
        return step(t, uv.x) * step(t, uv.y);
    }

    void main (void) {
        vec2 uv = (gl_FragCoord.xy - offset) / resolution;
        vec2 uvr = uv, uvg = uv, uvb = uv;

        float t = mod(time, 30.);

        float amp = 10. / resolution.x;

        if (abs(nn(uv.y, t)) > 1.) {
            uvr.x += nn(uv.y, t) * amp;
            uvg.x += nn(uv.y, t + 10.) * amp;
            uvb.x += nn(uv.y, t + 20.) * amp;
        }

        vec4 cr = readTex(src, uvr);
        vec4 cg = readTex(src, uvg);
        vec4 cb = readTex(src, uvb);

        outColor = vec4(
            cr.r,
            cg.g,
            cb.b,
            smoothstep(.0, 1., cr.a + cg.a + cb.a)
        );
    }
    `,halftone:`
    // Halftone Effect by zoidberg
    // https://www.interactiveshaderformat.com/sketches/234

    ${M}
    ${I}

    // TODO: uniform
    #define gridSize 10.0
    #define dotSize 0.7
    #define smoothing 0.15
    #define speed 1.0

    #define IMG_PIXEL(x, y) readTex(x, (y - offset) / resolution);

    vec4 gridRot = vec4(15.0, 45.0, 75.0, 0.0);

    // during calculation we find the closest dot to a frag, determine its size, and then determine the size of the four dots above/below/right/left of it. this array of offsets move "one left", "one up", "one right", and "one down"...
    vec2 originOffsets[4];

    void main() {
        vec2 fragCoord = gl_FragCoord.xy - offset;

        // a halftone is an overlapping series of grids of dots
        // each grid of dots is rotated by a different amount
        // the size of the dots determines the colors. the shape of the dot should never change (always be a dot with regular edges)
        originOffsets[0] = vec2(-1.0, 0.0);
        originOffsets[1] = vec2(0.0, 1.0);
        originOffsets[2] = vec2(1.0, 0.0);
        originOffsets[3] = vec2(0.0, -1.0);

        vec3 rgbAmounts = vec3(0.0);

        // for each of the channels (i) of RGB...
        for (float i=0.0; i<3.0; ++i) {
            // figure out the rotation of the grid in radians
            float rotRad = radians(gridRot[int(i)]);

            // the grids are rotated counter-clockwise- to find the nearest dot, take the fragment pixel loc,
            // rotate it clockwise, and split by the grid to find the center of the dot. then rotate this
            // coord counter-clockwise to yield the location of the center of the dot in pixel coords local to the render space
            mat2 ccTrans = mat2(vec2(cos(rotRad), sin(rotRad)), vec2(-1.0*sin(rotRad), cos(rotRad)));
            mat2 cTrans = mat2(vec2(cos(rotRad), -1.0*sin(rotRad)), vec2(sin(rotRad), cos(rotRad)));

            // find the location of the frag in the grid (prior to rotating it)
            vec2 gridFragLoc = cTrans * fragCoord.xy;

            // find the center of the dot closest to the frag- there's no "round" in GLSL 1.2, so do a "floor" to find the dot to the bottom-left of the frag, then figure out if the frag would be in the top and right halves of that square to find the closest dot to the frag
            vec2 gridOriginLoc = vec2(floor(gridFragLoc.x/gridSize), floor(gridFragLoc.y/gridSize));

            vec2 tmpGridCoords = gridFragLoc/vec2(gridSize);
            bool fragAtTopOfGrid = ((tmpGridCoords.y-floor(tmpGridCoords.y)) > (gridSize/2.0)) ? true : false;
            bool fragAtRightOfGrid = ((tmpGridCoords.x-floor(tmpGridCoords.x)) > (gridSize/2.0)) ? true : false;
            if (fragAtTopOfGrid)
                gridOriginLoc.y = gridOriginLoc.y + 1.0;
            if (fragAtRightOfGrid)
                gridOriginLoc.x = gridOriginLoc.x + 1.0;

            // ...at this point, "gridOriginLoc" contains the grid coords of the nearest dot to the fragment being rendered
            // convert the location of the center of the dot from grid coords to pixel coords
            vec2 gridDotLoc = vec2(gridOriginLoc.x*gridSize, gridOriginLoc.y*gridSize) + vec2(gridSize/2.0);

            // rotate the pixel coords of the center of the dot so they become relative to the rendering space
            vec2 renderDotLoc = ccTrans * gridDotLoc;

            // get the color of the pixel of the input image under this dot (the color will ultimately determine the size of the dot)
            vec4 renderDotImageColorRGB = IMG_PIXEL(src, renderDotLoc + offset);

            // the amount of this channel is taken from the same channel of the color of the pixel of the input image under this halftone dot
            float imageChannelAmount = renderDotImageColorRGB[int(i)];

            // the size of the dot is determined by the value of the channel
            float dotRadius = imageChannelAmount * (gridSize * dotSize);
            float fragDistanceToDotCenter = distance(fragCoord.xy, renderDotLoc);
            if (fragDistanceToDotCenter < dotRadius) {
                rgbAmounts[int(i)] += smoothstep(dotRadius, dotRadius-(dotRadius*smoothing), fragDistanceToDotCenter);
            }

            // calcluate the size of the dots abov/below/to the left/right to see if they're overlapping
            for (float j=0.0; j<4.0; ++j) {
                gridDotLoc = vec2((gridOriginLoc.x+originOffsets[int(j)].x)*gridSize, (gridOriginLoc.y+originOffsets[int(j)].y)*gridSize) + vec2(gridSize/2.0);

                renderDotLoc = ccTrans * gridDotLoc;
                renderDotImageColorRGB = IMG_PIXEL(src, renderDotLoc + offset);

                imageChannelAmount = renderDotImageColorRGB[int(i)];
                dotRadius = imageChannelAmount * (gridSize*1.50/2.0);
                fragDistanceToDotCenter = distance(fragCoord.xy, renderDotLoc);
                if (fragDistanceToDotCenter < dotRadius) {
                    rgbAmounts[int(i)] += smoothstep(dotRadius, dotRadius-(dotRadius*smoothing), fragDistanceToDotCenter);
                }
            }
        }

        vec2 uv = (gl_FragCoord.xy - offset) / resolution;
        vec4 original = readTex(src, uv);
        float alpha = step(.1, rgbAmounts[0] + rgbAmounts[1] + rgbAmounts[2] + original.a);

        outColor = vec4(rgbAmounts[0], rgbAmounts[1], rgbAmounts[2], alpha);
    }
    `,sinewave:`
    ${M}
    ${I}

    vec4 draw(vec2 uv) {
        vec2 uvr = uv, uvg = uv, uvb = uv;

        float amp = 20. / resolution.x;

        uvr.x += sin(uv.y * 7. + time * 3.) * amp;
        uvg.x += sin(uv.y * 7. + time * 3. + .4) * amp;
        uvb.x += sin(uv.y * 7. + time * 3. + .8) * amp;

        vec4 cr = readTex(src, uvr);
        vec4 cg = readTex(src, uvg);
        vec4 cb = readTex(src, uvb);

        return vec4(
            cr.r,
            cg.g,
            cb.b,
            cr.a + cg.a + cb.a
        );
    }

    void main (void) {
        vec2 uv = (gl_FragCoord.xy - offset) / resolution;

        // x blur
        vec2 dx = vec2(2, 0) / resolution.x;
        outColor = (draw(uv) * 2. + draw(uv + dx) + draw(uv - dx)) / 4.;
    }
    `,shine:`
    ${M}
    ${I}

    void main (void) {
        vec2 uv = (gl_FragCoord.xy - offset) / resolution;

        vec2 p = uv * 2. - 1.;
        float a = atan(p.y, p.x);

        vec4 col = readTex(src, uv);
        float gray = length(col.rgb);

        float level = 1. + sin(a * 10. + time * 3.) * 0.2;

        outColor = vec4(1, 1, .5, col.a) * level;
    }
    `,blink:`
    ${M}
    ${I}

    void main (void) {
        vec2 uv = (gl_FragCoord.xy - offset) / resolution;

        outColor = readTex(src, uv) * (sin(time * 5.) * 0.2 + 0.8);
    }

    `,spring:`
    ${M}
    ${I}

    void main (void) {
        vec2 uv = (gl_FragCoord.xy - offset) / resolution;
        uv = (uv - .5) * (1.05 + sin(time * 5.) * 0.05) + .5;
        outColor = readTex(src, uv);
    }
    `,duotone:`
    ${M}
    ${I}

    uniform vec4 color1;
    uniform vec4 color2;
    uniform float speed;

    void main (void) {
        vec2 uv = (gl_FragCoord.xy - offset) / resolution;
        vec4 color = readTex(src, uv);

        float gray = dot(color.rgb, vec3(0.2, 0.7, 0.08));
        float t = mod(gray * 2.0 + time * speed, 2.0);

        if (t < 1.) {
            outColor = mix(color1, color2, fract(t));
        } else {
            outColor = mix(color2, color1, fract(t));
        }

        outColor *= color.a;
    }
    `,tritone:`
    ${M}
    ${I}

    uniform vec4 color1;
    uniform vec4 color2;
    uniform vec4 color3;
    uniform float speed;

    void main (void) {
        vec2 uv = (gl_FragCoord.xy - offset) / resolution;
        vec4 color = readTex(src, uv);

        float gray = dot(color.rgb, vec3(0.2, 0.7, 0.08));
        float t = mod(gray * 3.0 + time * speed, 3.0);

        if (t < 1.) {
            outColor = mix(color1, color2, fract(t));
        } else if (t < 2.) {
            outColor = mix(color2, color3, fract(t));
        } else {
            outColor = mix(color3, color1, fract(t));
        }

        outColor *= color.a;
    }
    `,hueShift:`
    ${M}
    ${I}

    uniform float shift;

    vec3 hsv2rgb(vec3 c) {
        vec4 K = vec4(1.0, 2.0 / 3.0, 1.0 / 3.0, 3.0);
        vec3 p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);
        return c.z * mix(K.xxx, clamp(p - K.xxx, 0.0, 1.0), c.y);
    }

    vec3 rgb2hsv(vec3 c) {
        vec4 K = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
        vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
        vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));

        float d = q.x - min(q.w, q.y);
        float e = 1.0e-10;
        return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
    }

    vec3 hueShift(vec3 rgb, float t) {
        vec3 hsv = rgb2hsv(rgb);
        hsv.x = fract(hsv.x + t);
        return hsv2rgb(hsv);
    }

    void main (void) {
        vec2 uv = (gl_FragCoord.xy - offset) / resolution;
        vec4 color = readTex(src, uv);
        color.rgb = hueShift(color.rgb, shift);
        outColor = color;
    }
    `,warpReveal:`
    ${M}
    uniform float enterProgress;
    uniform float leaveProgress;

    ${I}

    void main (void) {
        vec2 uv = (gl_FragCoord.xy - offset) / resolution;

        float t = enterProgress * (1. - leaveProgress);

        if (t == 0.) {
            discard;
        }

        if (t < 1.) {
            uv.x += sin(floor(uv.y * 300.)) * 3. * exp(t * -10.);
        }

        outColor = readTex(src, uv);
    }
    `,slitScanReveal:`
    ${M}
    ${I}

    uniform float enterProgress;
    uniform float leaveProgress;

    void main (void) {
        vec2 uv = (gl_FragCoord.xy - offset) / resolution;

        // Hidden before enter and after leave
        if (enterProgress == 0.) {
            discard;
        }

        if (0. < leaveProgress) {
            // Leaving
            float t = 1. - leaveProgress;
            uv.y = uv.y < t ? uv.y : t;
        } else if (enterProgress < 1.) {
            // Entering
            float t = 1. - enterProgress;
            uv.y = uv.y < t ? t : uv.y;
        }

        outColor = readTex(src, uv);
    }
    `,pixelateReveal:`
    ${M}
    ${I}

    uniform float enterProgress;
    uniform float leaveProgress;

    void main (void) {
        vec2 uv = (gl_FragCoord.xy - offset) / resolution;

        float t = enterProgress * (1. - leaveProgress);

        if (t == 0.) {
            discard;
        } else if (t < 1.) {
            float b = max(1., floor(t * 64.));
            uv = (floor(uv * b) + .5) / b;
        }

        outColor = readTex(src, uv);
    }
    `,focusReveal:`
    ${M}
    ${I}

    uniform float intersection;

    void main (void) {
        vec2 uv = (gl_FragCoord.xy - offset) / resolution;
        float t = smoothstep(0., 1., intersection);

        outColor = mix(
            readTex(src, uv + vec2(1. - t, 0)),
            readTex(src, uv + vec2(-(1. - t), 0)),
            0.5
        ) * intersection;
    }
    `,invert:`
    ${M}
    ${I}

    void main() {
        vec2 uv = (gl_FragCoord.xy - offset) / resolution;
        vec4 color = readTex(src, uv);
        outColor = vec4(1.0 - color.rgb, color.a);
    }
    `,grayscale:`
    ${M}
    ${I}

    void main() {
        vec2 uv = (gl_FragCoord.xy - offset) / resolution;
        vec4 color = readTex(src, uv);
        float gray = dot(color.rgb, vec3(0.299, 0.587, 0.114));
        outColor = vec4(vec3(gray), color.a);
    }
    `,vignette:`
    ${M}
    ${I}

    uniform float intensity;
    uniform float radius;
    uniform float power;

    void main() {
        vec2 uv = (gl_FragCoord.xy - offset) / resolution;
        outColor = readTex(src, uv);

        vec2 p = uv * 2.0 - 1.0;
        p.x *= resolution.x / resolution.y;

        float l = max(length(p) - radius, 0.);
        outColor *= 1. - pow(l, power) * intensity;
    }
    `,chromatic:`
    ${M}
    ${I}

    uniform float intensity;
    uniform float radius;
    uniform float power;


    vec4 mirrorTex(sampler2D tex, vec2 uv) {
        vec2 uv2 = 1. - abs(1. - mod(uv, 2.0));
        return texture(tex, uv2);
    }

    void main() {
        vec2 uv = (gl_FragCoord.xy - offset) / resolution;

        vec2 p = uv * 2.0 - 1.0;
        p.x *= resolution.x / resolution.y;

        float l = max(length(p) - radius, 0.);
        float d = pow(l, power) * (intensity * 0.1);

        vec2 uvR = (uv - .5) / (1.0 + d * 1.) + 0.5;
        vec2 uvG = (uv - .5) / (1.0 + d * 2.) + 0.5;
        vec2 uvB = (uv - .5) / (1.0 + d * 3.) + 0.5;

        vec4 cr = mirrorTex(src, uvR);
        vec4 cg = mirrorTex(src, uvG);
        vec4 cb = mirrorTex(src, uvB);

        outColor = vec4(cr.r, cg.g, cb.b, (cr.a + cg.a + cb.a) / 3.0);
    }
    `},tt={...se,slitScanTransition:se.slitScanReveal,warpTransition:se.warpReveal,pixelateTransition:se.pixelateReveal,focusTransition:se.focusReveal};function Y(r){return r.tagName==="CANVAS"&&(r.hasAttribute("layoutsubtree")||r.getAttribute("content")==="drawable")}function j(r,e){r.setAttribute("layoutsubtree",""),r.setAttribute("content","drawable"),e?.setAttribute("drawable","")}function qr(r,e,t,i){if(e.width<=0||e.height<=0)return null;let s=e.left-r.left,n=e.top-r.top;return s+e.width<=0||n+e.height<=0||s>=r.width||n>=r.height?null:[s*t,n*i,e.width*t,e.height*i]}function Kr(r){let e=r.getBoundingClientRect(),t=getComputedStyle(r),i=Number.parseFloat(t.paddingLeft)||0,s=Number.parseFloat(t.paddingRight)||0,n=Number.parseFloat(t.paddingTop)||0,o=Number.parseFloat(t.paddingBottom)||0,a=r.clientWidth>0?e.width/r.offsetWidth:1,f=r.clientHeight>0?e.height/r.offsetHeight:1;return{left:e.left+(r.clientLeft+i)*a,top:e.top+(r.clientTop+n)*f,width:Math.max(0,r.clientWidth-i-s)*a,height:Math.max(0,r.clientHeight-n-o)*f}}function Yr(r){return typeof r.checkVisibility=="function"?r.checkVisibility({visibilityProperty:!0,opacityProperty:!0}):getComputedStyle(r).visibility!=="hidden"}function Pt(r,e){let t=e.querySelectorAll("canvas");if(t.length===0)return;let i=e.getBoundingClientRect();if(i.width<=0||i.height<=0)return;let s=r.canvas.width/i.width,n=r.canvas.height/i.height;for(let o of t){if(o.width===0||o.height===0||!Yr(o))continue;let a=qr(i,Kr(o),s,n);if(a)try{r.drawImage(o,...a)}catch{}}}function H(r){return r.currentSrc||r.src}function Ct(r,e){let t=r.getBoundingClientRect(),i=r.cloneNode(!0),s=[r,...r.querySelectorAll("*")],n=[i,...i.querySelectorAll("*")],o=[],a=[];for(let u=0;u<s.length&&u<n.length;u++){let l=s[u],h=n[u];(l.scrollTop||l.scrollLeft)&&o.push([h,l.scrollTop,l.scrollLeft]),l instanceof HTMLScriptElement?a.push([h,document.createComment("script")]):l instanceof HTMLCanvasElement||l instanceof HTMLVideoElement?a.push([h,Qr(l)]):l instanceof HTMLIFrameElement?a.push([h,Zr(l)]):l instanceof HTMLInputElement&&h instanceof HTMLInputElement?(h.value=l.value,h.checked=l.checked):l instanceof HTMLTextAreaElement&&h instanceof HTMLTextAreaElement?h.value=l.value:l instanceof HTMLSelectElement&&h instanceof HTMLSelectElement?h.selectedIndex=l.selectedIndex:l instanceof HTMLMediaElement&&h.removeAttribute("autoplay")}for(let[u,l]of a)u.replaceWith(l);i.setAttribute("aria-hidden","true");let f=i.style;f.setProperty("position","fixed"),f.setProperty("left",`${t.left}px`),f.setProperty("top",`${t.top}px`),f.setProperty("width",`${t.width}px`),f.setProperty("height",`${t.height}px`),f.setProperty("box-sizing","border-box"),f.setProperty("margin","0"),f.setProperty("pointer-events","none"),f.setProperty("z-index",e.toString()),r.parentNode?.insertBefore(i,r);let c=i.getBoundingClientRect();(c.left!==t.left||c.top!==t.top)&&(f.setProperty("left",`${t.left*2-c.left}px`),f.setProperty("top",`${t.top*2-c.top}px`));for(let[u,l,h]of o)u.scrollTop=l,u.scrollLeft=h;return jr(s,n),()=>{i.remove()}}function jr(r,e){let t=r[0],i=e[0];if(!t||!i||typeof t.getAnimations!="function")return;let s=(f,c)=>{if(!("animationName"in f))return null;let u=f.effect,l=u?.target,h=l?c.get(l):void 0;return h===void 0?null:`${h}|${u?.pseudoElement??""}|${f.animationName}`},n=new Map(e.map((f,c)=>[f,c])),o=new Map;for(let f of i.getAnimations({subtree:!0})){let c=s(f,n);c&&o.set(c,f)}let a=new Map(r.map((f,c)=>[f,c]));for(let f of t.getAnimations({subtree:!0})){let c=s(f,a),u=c&&o.get(c);u&&(u.currentTime=f.currentTime,u.pause())}}function At(r,e){let t=r.getBoundingClientRect(),i=getComputedStyle(r);e.className=r.className,e.style.cssText=r.style.cssText,e.style.width=`${t.width}px`,e.style.height=`${t.height}px`,e.style.display=i.display==="inline"?"inline-block":i.display,e.style.boxSizing="border-box"}function Qr(r){let e=document.createElement("canvas"),t=r instanceof HTMLVideoElement?r.videoWidth:r.width,i=r instanceof HTMLVideoElement?r.videoHeight:r.height;e.width=Math.max(1,t),e.height=Math.max(1,i),At(r,e);try{e.getContext("2d")?.drawImage(r,0,0,e.width,e.height)}catch{}return e}function Zr(r){let e=document.createElement("div");return At(r,e),e}function ei(r){let e=H(r);if(!e||e.startsWith("data:"))return!1;try{return new URL(e,location.href).origin!==location.origin}catch{return!1}}async function ti(r){let t=await(await fetch(r)).blob();return URL.createObjectURL(t)}async function ri(r){let t=Array.from(r.querySelectorAll("img")).filter(n=>n.complete&&n.naturalWidth>0&&ei(n));if(t.length===0)return()=>{};let i=new Map,s=[];return await Promise.all(t.map(async n=>{try{let o=H(n),a=await ti(o);i.set(n,o),s.push(a),await new Promise(f=>{n.addEventListener("load",()=>f(),{once:!0}),n.src=a})}catch{}})),()=>{for(let[n,o]of i)n.src=o;for(let n of s)URL.revokeObjectURL(n)}}var ii=["margin-top","margin-right","margin-bottom","margin-left"],Mt=new Set(["IMG","VIDEO","CANVAS","IFRAME","EMBED","OBJECT","INPUT","TEXTAREA","SELECT"]),si=["position","top","right","bottom","left","float","flex","flex-grow","flex-shrink","flex-basis","align-self","justify-self","place-self","order","grid-column","grid-column-start","grid-column-end","grid-row","grid-row-start","grid-row-end","grid-area"],ni=new Set(["top","right","bottom","left"]),oi=["width","height","flex-grow","flex-shrink","min-width","max-width","overflow"],rt=new WeakMap,it=new WeakMap,st=new WeakMap,nt=new WeakMap,ot=new WeakMap,at=new WeakMap,ft=new WeakMap,ct=new WeakMap,lt=new WeakMap,ut=new WeakSet,ht=new WeakMap,ve=new WeakMap,ne=new WeakSet,pt=new WeakSet,ai=300,mt=/^[\d.e+-]+px$/;function fi(r,e){return new Promise(t=>{let i=o=>{clearTimeout(n),r.delete(s),t(o)},s=()=>i(!0),n=setTimeout(()=>i(!1),e);r.add(s)})}function dt(r){if(r)for(let e of[...r])e()}function oe(r,e,t){if(typeof r.moveBefore=="function")try{r.moveBefore(e,t);return}catch{}r.insertBefore(e,t)}function we(r,e=ai){let t=ve.get(r);if(!t)return;let i=fi(t,e);return r.requestPaint(),i}function It(r){if(ne.has(r))return()=>{};ne.add(r);let e=oi.map(o=>[o,r.style.getPropertyValue(o)]),t=getComputedStyle(r),i=r.getBoundingClientRect(),s=(o,a)=>mt.test(o)?o:`${a}px`,n=s(t.width,i.width);return r.style.setProperty("width",n),r.style.setProperty("height",s(t.height,i.height)),r.style.setProperty("flex-grow","0"),r.style.setProperty("flex-shrink","0"),r.style.setProperty("min-width",n),r.style.setProperty("max-width",n),r.style.setProperty("overflow","hidden"),()=>{if(!ne.has(r))return;ne.delete(r);for(let[a,f]of e)r.style.setProperty(a,f);let o=r.firstElementChild;if(o&&!pt.has(r)){let a=Math.round(o.getBoundingClientRect().height);r.style.setProperty("height",`${a}px`)}}}function Ut(r){ht.get(r)?.(),ht.delete(r)}function xe(r,e=!1){requestAnimationFrame(()=>{e||r.getContext("2d")?.clearRect(0,0,r.width,r.height),Ut(r)})}async function ye(r,e){j(r,r.firstElementChild);let t=r.getContext("2d");if(!t)throw new Error("Failed to get 2d context from layoutsubtree canvas");let{onCapture:i,maxSize:s,keepDrawn:n}=e,o=new Set;ve.set(r,o);let a=null,f=null,c=new Promise(p=>{f=p}),u=null,l=p=>{if(p){if(p===u)return;u=p}let g=r.firstElementChild;if(!g||r.width===0||r.height===0||g.getClientRects().length===0)return;g.hasAttribute("drawable")||g.setAttribute("drawable",""),t.clearRect(0,0,r.width,r.height),t.drawElementImage(g,0,0),Pt(t,g);let x=r.width,m=r.height;if(s&&(x>s||m>s)){let w=Math.min(s/x,s/m);x=Math.floor(x*w),m=Math.floor(m*w)}(!a||a.width!==x||a.height!==m)&&(a=new OffscreenCanvas(x,m));let v=a.getContext("2d");if(v){if(v.clearRect(0,0,x,m),v.drawImage(r,0,0,x,m),f){f(a),f=null,dt(o);return}n||t.clearRect(0,0,r.width,r.height),i(a),dt(o)}};r.onpaint=l,r.addEventListener("paint",l),it.set(r,l);let h=new ResizeObserver(p=>{for(let g of p){let x=g.devicePixelContentBoxSize?.[0];if(x)r.width=x.inlineSize,r.height=x.blockSize;else{let m=g.borderBoxSize?.[0];if(m){let v=window.devicePixelRatio;r.width=Math.round(m.inlineSize*v),r.height=Math.round(m.blockSize*v)}}}r.requestPaint()});h.observe(r,{box:"device-pixel-content-box"}),rt.set(r,h);let d=r.firstElementChild;if(d){let p=new ResizeObserver(g=>{if(ne.has(r)||pt.has(r))return;let x=g[0].borderBoxSize?.[0];if(!x)return;let m=`${Math.round(x.blockSize)}px`;m!==r.style.height&&r.style.setProperty("height",m)});p.observe(d),st.set(r,p)}return c}function ae(r){r.onpaint=null,dt(ve.get(r)),ve.delete(r);let e=it.get(r);e&&(r.removeEventListener("paint",e),it.delete(r));let t=rt.get(r);t&&(t.disconnect(),rt.delete(r));let i=st.get(r);i&&(i.disconnect(),st.delete(r))}function ci(r){let e={width:null,height:null};if(typeof r.computedStyleMap!="function"||Mt.has(r.tagName))return e;let t=r.computedStyleMap(),i=o=>t.get(o)?.toString()??"auto",s=i("position");if(s!=="fixed"&&s!=="absolute")return e;let n=(o,a,f)=>{let c=i(a),u=i(f);if(i(o)!=="auto"||c==="auto"||u==="auto")return null;let l=[`margin-${a}`,`margin-${f}`].map(h=>{let d=i(h);return o==="height"&&d.includes("%")?getComputedStyle(r).getPropertyValue(h):d}).filter(h=>h!=="auto");return`calc(${["100%",c,u,...l].join(" - ")})`};return{width:n("width","left","right"),height:n("height","top","bottom")}}var Lt=["padding-left","padding-right"],Bt=["border-left-width","border-right-width"];function li(r,e){let t=d=>({width:`${d}px`,minWidth:"auto",maxWidth:"none"});if(typeof r.computedStyleMap!="function")return r.style.width.endsWith("px")?t(e.width):null;let i=r.computedStyleMap(),s=d=>i.get(d)?.toString()??"auto",n=Mt.has(r.tagName),o=getComputedStyle(r),a=s("width");if(a==="auto"){if(!n)return null;a=o.width}if(!mt.test(a))return null;let f=s("display");if(!n&&f==="inline")return t(e.width);let c=s("min-width"),u=s("max-width");if(f==="table"||f==="inline-table"||!_t(c,"auto")||!_t(u,"none"))return t(ui(o));let l=[...Lt.map(s),...Bt.map(d=>o.getPropertyValue(d))].filter(d=>d!==""&&!/^0(px)?$/.test(d)),h=d=>{if(l.length===0)return d;let p=[d,...l].join(" + ");return s("box-sizing")==="border-box"?`max(${d}, ${p.slice(d.length+3)})`:`calc(${p})`};return{width:h(a),minWidth:c==="auto"?"auto":h(c),maxWidth:u==="none"?"none":h(u)}}function _t(r,e){return r===e||mt.test(r)||/^[\d.e+-]+%$/.test(r)||/^(calc|min|max|clamp)\(/.test(r)}function ui(r){let e=i=>Number.parseFloat(r.getPropertyValue(i))||0,t=Number.parseFloat(r.width)||0;if(r.boxSizing!=="border-box")for(let i of[...Lt,...Bt])t+=e(i);return t}async function be(r,e,t){let i=r.getBoundingClientRect(),s=ci(r),n=s.width?null:li(r,i),o=document.createElement("canvas");r.hasAttribute("drawable")||ut.add(r),j(o,r),o.className=r.className;let a=r.getAttribute("style");a&&o.setAttribute("style",a),o.style.setProperty("padding","0"),o.style.setProperty("border","none"),o.style.setProperty("box-sizing","content-box"),o.style.setProperty("background","transparent");let f=getComputedStyle(r),c=f.display==="inline"?"block":f.display;o.style.setProperty("display",c);let u=typeof r.computedStyleMap=="function"?r.computedStyleMap():null,l=b=>u?.get(b)?.toString()??f.getPropertyValue(b),h=b=>f.getPropertyValue(b),d=!!(s.width||n);for(let b of ii){let E=!(b==="margin-left"||b==="margin-right")||d;o.style.setProperty(b,E?l(b):h(b))}let p=f.position==="absolute"||f.position==="fixed",g=(b,S)=>p&&l(b)==="auto"&&l(S)==="auto",x=g("left","right"),m=g("top","bottom");for(let b of si){let S=h(b);ni.has(b)&&(S=(b==="left"||b==="right"?x:m)?h(b):l(b)),o.style.setProperty(b,S)}s.width?o.style.setProperty("width",s.width):n?(o.style.setProperty("width",n.width),o.style.setProperty("min-width",n.minWidth),o.style.setProperty("max-width",n.maxWidth)):o.style.setProperty("width","100%"),s.height?(o.style.setProperty("height",s.height),pt.add(o)):o.style.height||o.style.setProperty("height",`${i.height}px`);let v=window.devicePixelRatio;o.width=Math.round(i.width*v),o.height=Math.round(i.height*v),e.stillCover&&ht.set(o,Ct(r,e.stillCover.zIndex)),nt.set(r,r.style.margin),ot.set(r,r.style.width),at.set(r,r.style.boxSizing),r.parentNode?.insertBefore(o,r),getComputedStyle(o).display,oe(o,r,null),r.style.setProperty("margin","0"),r.style.setProperty("width","100%"),r.style.setProperty("box-sizing","border-box"),(s.width||s.height)&&(ft.set(r,r.style.position),r.style.setProperty("position","static")),s.height&&(ct.set(r,r.style.height),r.style.setProperty("height","100%"));let w=await ri(r);if(t?.aborted)throw w(),new Error("[VFX-JS] Wrapping was aborted.");lt.set(o,w);let y=await ye(o,e);if(t?.aborted)throw ae(o),new Error("[VFX-JS] Wrapping was aborted.");return{canvas:o,initialCapture:y}}function fe(r,e){ae(r),Ut(r);let t=lt.get(r);t&&(t(),lt.delete(r));let i=r.parentNode;i&&e.parentNode===r&&oe(i,e,r),r.remove(),ut.has(e)&&(e.removeAttribute("drawable"),ut.delete(e));let s=nt.get(e);s!==void 0&&(e.style.margin=s,nt.delete(e));let n=ot.get(e);n!==void 0&&(e.style.width=n,ot.delete(e));let o=at.get(e);o!==void 0&&(e.style.boxSizing=o,at.delete(e));let a=ft.get(e);a!==void 0&&(e.style.position=a,ft.delete(e));let f=ct.get(e);f!==void 0&&(e.style.height=f,ct.delete(e))}var ce;function Q(){if(ce!==void 0)return ce;try{let r=document.createElement("canvas"),e=r.getContext("2d");ce=e!==null&&typeof e.drawElementImage=="function"&&typeof r.requestPaint=="function"}catch{ce=!1}return ce}var Dt=`#version 300 es
precision highp float;
in vec2 uvContent;
out vec4 outColor;
uniform sampler2D from;
uniform sampler2D src;
uniform vec4 srcRectUv;
uniform float t;
uniform float reverse;
uniform vec2 resolution;
uniform float time;

bool inRange(vec2 p) {
  return all(greaterThanEqual(p, vec2(0.0))) && all(lessThanEqual(p, vec2(1.0)));
}
vec4 readFrom(vec2 p) {
  if (!inRange(p)) return vec4(0.0);
  return reverse > 0.5 ? texture(src, srcRectUv.xy + p * srcRectUv.zw) : texture(from, p);
}
vec4 readTo(vec2 p) {
  if (!inRange(p)) return vec4(0.0);
  return reverse > 0.5 ? texture(from, p) : texture(src, srcRectUv.xy + p * srcRectUv.zw);
}
`,hi=`
void main() {
  outColor = transition(uvContent, reverse > 0.5 ? 1.0 - t : t);
}
`;function Vt(r){return`${Dt}
${r}
${hi}`}var di=Dt.split(`
`).length;function kt(r){let e=r instanceof Error?r.message:String(r);if(!/compile failed|link failed/i.test(e))return null;let t=[];for(let i of e.matchAll(/ERROR:\s*\d+:(\d+):\s*(.*)/g)){let s=Number(i[1])-di;t.push(s>=1?`line ${s}: ${i[2]}`:i[2])}return t.length>0?t:[e.split(`
`)[0]]}var zt=new Map;function pi(r){let e=zt.get(r);return e===void 0&&(e=Vt(r),zt.set(r,e)),e}var Ot=new WeakMap;function mi(r){let e=Ot.get(r);return e||(e=new Set,Ot.set(r,e)),e}function gi(r,e){let[t,i,s,n]=r,[o,a,f,c]=e;return t<=o&&i<=a&&t+s>=o+f&&i+n>=a+c}function vi(r,e){let t=kt(e);t?(console.error(`[VFX-JS] transition "${r}" failed to compile; cutting to the new content.
  ${t.join(`
  `)}`),console.debug(e)):console.error(`[VFX-JS] transition "${r}" failed; cutting to the new content.`,e)}var le=class{ease;overflow;params;#t=null;constructor(e={}){this.params=e}uniforms(e){return{}}start(e){this.#t=e}end(){this.#t=null}outputRect(e){let t=this.#t?.overflow??this.overflow;if(t===void 0||gi(e.contentRect,e.canvasRect))return;if(t===!0)return e.canvasRect;let i=t*e.pixelRatio,[s,n,o,a]=e.contentRect;return[s-i,n-i,o+i*2,a+i*2]}render(e){if(e.holding){e.blit(e.src);return}let t=pi(this.frag),i=mi(e.gl);if(i.has(t)){e.cut(),e.blit(e.src);return}try{e.draw({frag:t,uniforms:{...this.uniforms(e),from:e.from,src:e.src,t:e.progress.t,reverse:e.reverse?1:0,resolution:[e.dims.elementPixel[0],e.dims.elementPixel[1]],time:e.time},target:e.target})}catch(s){i.add(t),vi(this.name,s),e.cut(),e.blit(e.src)}}};var ue=class extends le{name="crossfade";frag=`
vec4 transition(vec2 uv, float t) {
  return mix(readFrom(uv), readTo(uv), t);
}
`};var wi=r=>{let e=document.implementation.createHTMLDocument("test"),t=e.createRange();t.selectNodeContents(e.documentElement),t.deleteContents();let i=document.createElement("head");return e.documentElement.appendChild(i),e.documentElement.appendChild(t.createContextualFragment(r)),e.documentElement.setAttribute("xmlns",e.documentElement.namespaceURI),new XMLSerializer().serializeToString(e).replace(/<!DOCTYPE html>/,"")};async function q(r,e,t,i){let s=r.getBoundingClientRect(),n=window.devicePixelRatio,o=Math.ceil(s.width),a=Math.ceil(s.height),f=o*n,c=a*n,u=1,l=f,h=c;i&&(l>i||h>i)&&(u=Math.min(i/l,i/h),l=Math.floor(l*u),h=Math.floor(h*u));let d=t&&t.width===l&&t.height===h?t:new OffscreenCanvas(l,h),p=r.cloneNode(!0);await Nt(r,p),Ht(r,p),p.style.setProperty("opacity",e.toString()),p.style.setProperty("margin","0px"),bi(p),Xt(r,p),p.style.setProperty("box-sizing","border-box"),p.style.setProperty("width",`${o}px`),p.style.setProperty("height",`${a}px`);let g=p.outerHTML,x=wi(g),m=`<svg xmlns="http://www.w3.org/2000/svg" width="${f}" height="${c}"><foreignObject width="100%" height="100%">${x}</foreignObject></svg>`,v=await new Promise(b=>{let S=new Image;S.onload=()=>b(S),S.src=`data:image/svg+xml;charset=utf-8,${encodeURIComponent(m)}`}),w=d.getContext("2d");if(w===null)throw new Error("[VFX-JS] Failed to get 2D context");let y=()=>{w.clearRect(0,0,l,h);let b=n*u;w.scale(b,b),w.drawImage(v,0,0,f,c),w.setTransform(1,0,0,1,0,0)};if(y(),yi()&&p.querySelector("img"))for(let b=0;b<xi;b++)await new Promise(S=>setTimeout(S,16)),y();return d}var xi=3;function yi(){let r=navigator.userAgent;return/AppleWebKit/.test(r)&&!/Chrome\/|Chromium\//.test(r)}async function Nt(r,e){let t=window.getComputedStyle(r);for(let i of Array.from(t))/(-inline-|-block-|^inline-|^block-)/.test(i)||/^-webkit-.*(start|end|before|after|logical)/.test(i)||e.style.setProperty(i,t.getPropertyValue(i),t.getPropertyPriority(i));if(e.tagName==="INPUT")e.setAttribute("value",e.value);else if(e.tagName==="TEXTAREA")e.innerHTML=e.value;else if(e.tagName==="IMG")try{e.src=await Si(H(r))}catch{}for(let i=0;i<r.children.length;i++){let s=r.children[i],n=e.children[i];await Nt(s,n)}}function Ht(r,e){if(typeof r.computedStyleMap=="function")try{let t=r.computedStyleMap();for(let i of["margin-top","margin-right","margin-bottom","margin-left"]){let s=t.get(i);s instanceof CSSKeywordValue&&s.value==="auto"&&e.style.setProperty(i,"auto")}}catch{}for(let t=0;t<r.children.length;t++){let i=r.children[t],s=e.children[t];i instanceof HTMLElement&&s instanceof HTMLElement&&Ht(i,s)}}function bi(r){let e=r;for(;;){let t=e.style;if(Number.parseFloat(t.paddingTop)>0||Number.parseFloat(t.borderTopWidth)>0||t.getPropertyValue("overflow-x")&&t.getPropertyValue("overflow-x")!=="visible"||t.getPropertyValue("overflow-y")&&t.getPropertyValue("overflow-y")!=="visible"||t.display==="flex"||t.display==="grid"||t.display==="flow-root"||t.display==="inline-block")break;let i=e.firstElementChild;if(!i)break;i.style.setProperty("margin-top","0px"),e=i}for(e=r;;){let t=e.style;if(Number.parseFloat(t.paddingBottom)>0||Number.parseFloat(t.borderBottomWidth)>0||t.getPropertyValue("overflow-x")&&t.getPropertyValue("overflow-x")!=="visible"||t.getPropertyValue("overflow-y")&&t.getPropertyValue("overflow-y")!=="visible"||t.display==="flex"||t.display==="grid"||t.display==="flow-root"||t.display==="inline-block")break;let i=e.lastElementChild;if(!i)break;i.style.setProperty("margin-bottom","0px"),e=i}}function Xt(r,e){let t=-r.scrollLeft,i=-r.scrollTop;for(let s=0;s<r.children.length;s++){let n=r.children[s],o=e.children[s];!n||!(o instanceof HTMLElement||o instanceof SVGElement)||((t!==0||i!==0)&&Ei(o,t,i),Xt(n,o))}}function Ei(r,e,t){let i=r.style.getPropertyValue("translate"),[s="0px",n="0px",o]=i&&i!=="none"?Ti(i):[],a=`calc(${s} + ${e}px) calc(${n} + ${t}px)`;r.style.setProperty("translate",o?`${a} ${o}`:a)}function Ti(r){let e=[],t=0,i="";for(let s of r.trim())s==="("?t++:s===")"&&t--,s===" "&&t===0?(i&&e.push(i),i=""):i+=s;return i&&e.push(i),e}async function Si(r){let e=await fetch(r).then(t=>t.blob());return new Promise(t=>{let i=new FileReader;i.onload=function(){t(this.result)},i.readAsDataURL(e)})}var P=class{gl;texture;wrapS="clamp";wrapT="clamp";minFilter="linear";magFilter="linear";needsUpdate=!0;premultiplyAlpha=!1;source=null;#t;#e=!1;#r;#i;constructor(e,t,i){this.#t=e,this.gl=e.gl;let s=i?.externalHandle;this.#i=s!==void 0,s!==void 0?(this.texture=s,this.#e=!0,this.needsUpdate=!1):this.#s(),t&&(this.source=t),this.#r=i?.autoRegister!==!1&&!this.#i,this.#r&&e.addResource(this)}#s(){let e=this.gl.createTexture();if(!e)throw new Error("[VFX-JS] Failed to create texture");this.texture=e}restore(){this.#i||(this.#s(),this.#e=!1,this.needsUpdate=!0)}bind(e){let t=this.gl;t.activeTexture(t.TEXTURE0+e),t.bindTexture(t.TEXTURE_2D,this.texture),this.needsUpdate&&(this.#n(!1),this.needsUpdate=!1)}upload(e){let t=this.gl;t.activeTexture(t.TEXTURE0+e),t.bindTexture(t.TEXTURE_2D,this.texture),this.#n(!0),this.needsUpdate=!1}#n(e){let t=this.gl,i=this.source;if(t.pixelStorei(t.UNPACK_FLIP_Y_WEBGL,!0),t.pixelStorei(t.UNPACK_PREMULTIPLY_ALPHA_WEBGL,this.premultiplyAlpha),t.pixelStorei(t.UNPACK_ALIGNMENT,4),i)try{t.texImage2D(t.TEXTURE_2D,0,t.RGBA,t.RGBA,t.UNSIGNED_BYTE,i)}catch(s){if(e)throw s;console.error(s)}else if(!this.#e){let s=new Uint8Array([0,0,0,0]);t.texImage2D(t.TEXTURE_2D,0,t.RGBA,1,1,0,t.RGBA,t.UNSIGNED_BYTE,s)}this.#a(),this.#e=!0}#a(){let e=this.gl;e.texParameteri(e.TEXTURE_2D,e.TEXTURE_WRAP_S,Wt(e,this.wrapS)),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_WRAP_T,Wt(e,this.wrapT)),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_MIN_FILTER,Gt(e,this.minFilter)),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_MAG_FILTER,Gt(e,this.magFilter))}dispose(){this.#r&&this.#t.removeResource(this),this.#i||this.gl.deleteTexture(this.texture)}};function Wt(r,e){return e==="repeat"?r.REPEAT:e==="mirror"?r.MIRRORED_REPEAT:r.CLAMP_TO_EDGE}function Gt(r,e){return e==="nearest"?r.NEAREST:r.LINEAR}function Ee(r){return new Promise((e,t)=>{let i=new Image;i.crossOrigin="anonymous",i.onload=()=>e(i),i.onerror=t,i.src=r})}var $t=new WeakSet,z=class{gl;width;height;float;mipmap;depth;samples;fbo;resolveFbo=null;texture;depthTexture;#t;#e=0;#r;#i=null;#s=null;#n=!1;#a=!1;constructor(e,t,i,s={}){this.#t=e,this.gl=e.gl,this.width=Math.max(1,Math.floor(t)),this.height=Math.max(1,Math.floor(i)),this.float=s.float??!1,this.mipmap=s.mipmap??!1,this.depth=s.depth??!1,this.#r=s.samples===4,this.samples=this.#r&&this.#c()?4:1,this.texture=new P(e,void 0,{autoRegister:!1});let n=s.wrap;n!==void 0&&(typeof n=="string"?(this.texture.wrapS=n,this.texture.wrapT=n):(this.texture.wrapS=n[0],this.texture.wrapT=n[1])),s.filter!==void 0&&(this.texture.minFilter=s.filter,this.texture.magFilter=s.filter),this.depthTexture=null,this.depth&&(this.depthTexture=new P(e,void 0,{autoRegister:!1}),this.depthTexture.minFilter="nearest",this.depthTexture.magFilter="nearest"),this.#l(),e.addResource(this)}setSize(e,t){let i=Math.max(1,Math.floor(e)),s=Math.max(1,Math.floor(t));i===this.width&&s===this.height||(this.width=i,this.height=s,this.#l())}restore(){this.texture.restore(),this.depthTexture?.restore(),this.#l()}dispose(){this.#t.removeResource(this),this.gl.deleteFramebuffer(this.fbo),this.#p(this.resolveFbo,this.#i,this.#s),this.texture.dispose(),this.depthTexture?.dispose()}#c(){let e=this.gl,t=this.float?e.RGBA16F:e.RGBA8,i=e.getInternalformatParameter(e.RENDERBUFFER,t,e.SAMPLES);return!i||i.length>0&&i[0]>=4?!0:($t.has(e)||($t.add(e),console.warn("[VFX-JS] This GPU can't use samples: 4 for this render target format; using samples: 1.")),!1)}get version(){return this.#e}attachColorTo(e){let t=this.gl,i=t.COLOR_ATTACHMENT0+e;this.#i?t.framebufferRenderbuffer(t.FRAMEBUFFER,i,t.RENDERBUFFER,this.#i):t.framebufferTexture2D(t.FRAMEBUFFER,i,t.TEXTURE_2D,this.texture.texture,0)}attachDepthTo(){let e=this.gl;this.#s?e.framebufferRenderbuffer(e.FRAMEBUFFER,e.DEPTH_ATTACHMENT,e.RENDERBUFFER,this.#s):this.depthTexture&&e.framebufferTexture2D(e.FRAMEBUFFER,e.DEPTH_ATTACHMENT,e.TEXTURE_2D,this.depthTexture.texture,0)}markDirty(){this.samples!==1&&(this.#n=!0,this.#a=this.depth)}resolveColor(){this.#n&&(this.#n=!1,this.#f(this.gl.COLOR_BUFFER_BIT))}resolveDepth(){this.#a&&(this.#a=!1,this.#f(this.gl.DEPTH_BUFFER_BIT))}#f(e){let t=this.gl;t.disable(t.SCISSOR_TEST),t.bindFramebuffer(t.READ_FRAMEBUFFER,this.fbo),t.bindFramebuffer(t.DRAW_FRAMEBUFFER,this.resolveFbo),t.blitFramebuffer(0,0,this.width,this.height,0,0,this.width,this.height,e,t.NEAREST),t.bindFramebuffer(t.READ_FRAMEBUFFER,null),t.bindFramebuffer(t.DRAW_FRAMEBUFFER,null)}generateMipmaps(){if(!this.mipmap)return;this.resolveColor();let e=this.gl;e.bindTexture(e.TEXTURE_2D,this.texture.texture),e.generateMipmap(e.TEXTURE_2D),e.bindTexture(e.TEXTURE_2D,null)}#l(){let e=this.gl,t=this.fbo,i=this.resolveFbo,s=this.#i,n=this.#s,o=e.createFramebuffer();if(!o)throw new Error("[VFX-JS] Failed to create framebuffer");let a=null;if(this.samples>1){if(a=e.createFramebuffer(),!a)throw e.deleteFramebuffer(o),new Error("[VFX-JS] Failed to create framebuffer");this.fbo=a,this.resolveFbo=o}else this.fbo=o;let f=this.texture.texture;e.bindTexture(e.TEXTURE_2D,f);let c=this.#t.floatLinearFilter&&!this.#r;if(this.float&&c&&!this.#t.floatBlend)throw new Error("[VFX-JS] EXT_float_blend is not supported.");let u=this.float?c?e.RGBA32F:e.RGBA16F:e.RGBA8,l=this.float?c?e.FLOAT:e.HALF_FLOAT:e.UNSIGNED_BYTE;if(this.mipmap){let m=Math.floor(Math.log2(Math.max(this.width,this.height)))+1,v=this.width,w=this.height;for(let y=0;y<m;y++)e.texImage2D(e.TEXTURE_2D,y,u,v,w,0,e.RGBA,l,null),v=Math.max(1,v>>1),w=Math.max(1,w>>1)}else e.texImage2D(e.TEXTURE_2D,0,u,this.width,this.height,0,e.RGBA,l,null);let h=this.texture.minFilter==="nearest"?e.NEAREST:e.LINEAR,d=this.texture.magFilter==="nearest"?e.NEAREST:e.LINEAR,p=this.mipmap?this.texture.minFilter==="nearest"?e.NEAREST_MIPMAP_NEAREST:e.LINEAR_MIPMAP_LINEAR:h,g=Jt(e,this.texture.wrapS),x=Jt(e,this.texture.wrapT);e.texParameteri(e.TEXTURE_2D,e.TEXTURE_MIN_FILTER,p),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_MAG_FILTER,d),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_WRAP_S,g),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_WRAP_T,x),e.bindFramebuffer(e.FRAMEBUFFER,o),e.framebufferTexture2D(e.FRAMEBUFFER,e.COLOR_ATTACHMENT0,e.TEXTURE_2D,f,0),this.depthTexture&&this.#w(this.depthTexture),a&&this.#u(a,u),e.bindFramebuffer(e.FRAMEBUFFER,null),e.bindTexture(e.TEXTURE_2D,null),this.#n=!1,this.#a=!1,this.#e++,this.texture.needsUpdate=!1,this.texture.source=null,t&&e.deleteFramebuffer(t),this.#p(i,s,n)}#u(e,t){let i=this.gl;i.bindFramebuffer(i.FRAMEBUFFER,e),this.#i=this.#h(t),i.framebufferRenderbuffer(i.FRAMEBUFFER,i.COLOR_ATTACHMENT0,i.RENDERBUFFER,this.#i),this.#s=null,this.depth&&(this.#s=this.#h(i.DEPTH_COMPONENT24),i.framebufferRenderbuffer(i.FRAMEBUFFER,i.DEPTH_ATTACHMENT,i.RENDERBUFFER,this.#s)),i.bindRenderbuffer(i.RENDERBUFFER,null)}#h(e){let t=this.gl,i=t.createRenderbuffer();if(!i)throw new Error("[VFX-JS] Failed to create renderbuffer");return t.bindRenderbuffer(t.RENDERBUFFER,i),t.renderbufferStorageMultisample(t.RENDERBUFFER,this.samples,e,this.width,this.height),i}#p(e,t,i){let s=this.gl;e&&s.deleteFramebuffer(e),t&&s.deleteRenderbuffer(t),i&&s.deleteRenderbuffer(i)}#w(e){let t=this.gl;t.bindTexture(t.TEXTURE_2D,e.texture),t.texImage2D(t.TEXTURE_2D,0,t.DEPTH_COMPONENT24,this.width,this.height,0,t.DEPTH_COMPONENT,t.UNSIGNED_INT,null),t.texParameteri(t.TEXTURE_2D,t.TEXTURE_MIN_FILTER,t.NEAREST),t.texParameteri(t.TEXTURE_2D,t.TEXTURE_MAG_FILTER,t.NEAREST),t.texParameteri(t.TEXTURE_2D,t.TEXTURE_WRAP_S,t.CLAMP_TO_EDGE),t.texParameteri(t.TEXTURE_2D,t.TEXTURE_WRAP_T,t.CLAMP_TO_EDGE),t.texParameteri(t.TEXTURE_2D,t.TEXTURE_COMPARE_MODE,t.NONE),t.framebufferTexture2D(t.FRAMEBUFFER,t.DEPTH_ATTACHMENT,t.TEXTURE_2D,e.texture,0),e.needsUpdate=!1,e.source=null}};function Jt(r,e){return e==="repeat"?r.REPEAT:e==="mirror"?r.MIRRORED_REPEAT:r.CLAMP_TO_EDGE}function Te(r,e,t,i){return{x:r.left+t,y:e-i-r.bottom,w:r.right-r.left,h:r.bottom-r.top}}function W(r,e,t,i){return{x:r,y:e,w:t,h:i}}var N=class{#t;#e;#r;#i;constructor(e,t,i,s,n,o={}){this.#t=t,this.#e=i,this.#r=s;let a=t*s,f=i*s,c={float:n,wrap:o.wrap,filter:o.filter,mipmap:o.mipmap,depth:o.depth,samples:o.samples};this.#i=[new z(e,a,f,c),new z(e,a,f,c)]}get read(){return this.#i[0]}get texture(){return this.#i[0].texture}get target(){return this.#i[1]}get framebuffers(){return this.#i}resize(e,t){if(e===this.#t&&t===this.#e)return;this.#t=e,this.#e=t;let i=e*this.#r,s=t*this.#r;this.#i[0].setSize(i,s),this.#i[1].setSize(i,s)}swap(){this.#i=[this.#i[1],this.#i[0]]}getViewport(){return W(0,0,this.#t,this.#e)}dispose(){this.#i[0].dispose(),this.#i[1].dispose()}};var Re=Object.freeze({__brand:"EffectQuad"});function qt(r){return r===Re}function Ri(r,e){switch(e){case"lines":return r.LINES;case"lineStrip":return r.LINE_STRIP;case"points":return r.POINTS;default:return r.TRIANGLES}}function Fi(r,e){if(e instanceof Float32Array)return r.FLOAT;if(e instanceof Uint8Array)return r.UNSIGNED_BYTE;if(e instanceof Uint16Array)return r.UNSIGNED_SHORT;if(e instanceof Uint32Array)return r.UNSIGNED_INT;if(e instanceof Int8Array)return r.BYTE;if(e instanceof Int16Array)return r.SHORT;if(e instanceof Int32Array)return r.INT;throw new Error("[VFX-JS] Unsupported attribute typed array")}function Pi(r,e){if(ArrayBuffer.isView(e)&&!(e instanceof DataView))return{name:r,data:e,itemSize:2,normalized:!1,perInstance:!1};let t=e;return{name:r,data:t.data,itemSize:t.itemSize,normalized:t.normalized??!1,perInstance:t.perInstance??!1}}var gt=class{gl;vao;#t;#e;#r;#i=[];#s=null;mode;indexType=0;hasIndices=!1;drawCount=0;drawStart=0;instanceCount;#n=!1;constructor(e,t,i){this.#t=e,this.gl=e.gl,this.#e=t,this.#r=i,this.mode=Ri(this.gl,t.mode),this.instanceCount=t.instanceCount??0,this.#a(),e.addResource(this),this.#n=!0}#a(){let e=this.gl,t=e.createVertexArray();if(!t)throw new Error("[VFX-JS] Failed to create VAO");this.vao=t,e.bindVertexArray(t);let i=this.#r.program,s=null;for(let[c,u]of Object.entries(this.#e.attributes)){let l=Pi(c,u),h=e.getAttribLocation(i,l.name);if(h<0)continue;let d=e.createBuffer();if(!d)throw new Error(`[VFX-JS] Failed to create VBO for "${l.name}"`);this.#i.push(d),e.bindBuffer(e.ARRAY_BUFFER,d),e.bufferData(e.ARRAY_BUFFER,l.data,e.STATIC_DRAW);let p=Fi(e,l.data);e.enableVertexAttribArray(h),p===e.FLOAT||p===e.HALF_FLOAT||l.normalized?e.vertexAttribPointer(h,l.itemSize,p,l.normalized,0,0):e.vertexAttribIPointer(h,l.itemSize,p,0,0),l.perInstance&&e.vertexAttribDivisor(h,1),c==="position"&&s===null&&(s=l.data.length/l.itemSize)}let n=0,o=this.#e.indices;if(o){let c=e.createBuffer();if(!c)throw new Error("[VFX-JS] Failed to create IBO");this.#s=c,e.bindBuffer(e.ELEMENT_ARRAY_BUFFER,c),e.bufferData(e.ELEMENT_ARRAY_BUFFER,o,e.STATIC_DRAW),this.hasIndices=!0,this.indexType=o instanceof Uint32Array?e.UNSIGNED_INT:e.UNSIGNED_SHORT,n=o.length}else this.hasIndices=!1;e.bindVertexArray(null),e.bindBuffer(e.ARRAY_BUFFER,null),this.#s&&e.bindBuffer(e.ELEMENT_ARRAY_BUFFER,null);let a=this.hasIndices?n:s??0,f=this.#e.drawRange;this.drawStart=f?.start??0,this.drawCount=f?.count!==void 0?f.count:Math.max(0,a-this.drawStart)}restore(){this.#i=[],this.#s=null,this.#a()}draw(){let e=this.gl;e.bindVertexArray(this.vao),this.hasIndices?this.instanceCount>0?e.drawElementsInstanced(this.mode,this.drawCount,this.indexType,this.drawStart*(this.indexType===e.UNSIGNED_INT?4:2),this.instanceCount):e.drawElements(this.mode,this.drawCount,this.indexType,this.drawStart*(this.indexType===e.UNSIGNED_INT?4:2)):this.instanceCount>0?e.drawArraysInstanced(this.mode,this.drawStart,this.drawCount,this.instanceCount):e.drawArrays(this.mode,this.drawStart,this.drawCount)}dispose(){this.#n&&(this.#t.removeResource(this),this.#n=!1);let e=this.gl;e.deleteVertexArray(this.vao);for(let t of this.#i)e.deleteBuffer(t);this.#s&&e.deleteBuffer(this.#s),this.#i=[],this.#s=null}},Se=class{#t;#e;#r=new WeakMap;#i=new Set;constructor(e,t){this.#t=e,this.#e=t}get quad(){return this.#e}resolve(e,t){let i=this.#r.get(e);i||(i=new Map,this.#r.set(e,i));let s=i.get(t);return s||(s=new gt(this.#t,e,t),i.set(t,s),this.#i.add(s)),s}release(e){let t=this.#r.get(e);if(t){for(let i of t.values())i.dispose(),this.#i.delete(i);this.#r.delete(e)}}dispose(){for(let e of this.#i)e.dispose();this.#i.clear()}};var Fe=class{gl;fbo;members;#t;#e;#r=[];#i=-1;constructor(e,t,i){this.#t=e,this.gl=e.gl,this.members=t,this.#e=i,this.fbo=this.#s(),this.#a(),this.gl.bindFramebuffer(this.gl.FRAMEBUFFER,null),e.addResource(this)}get width(){return this.members[0].width}get height(){return this.members[0].height}bind(){if(this.#n()){this.#a();return}this.gl.bindFramebuffer(this.gl.FRAMEBUFFER,this.fbo)}restore(){this.fbo=this.#s(),this.#a(),this.gl.bindFramebuffer(this.gl.FRAMEBUFFER,null)}dispose(){this.#t.removeResource(this),this.gl.deleteFramebuffer(this.fbo)}#s(){let e=this.gl.createFramebuffer();if(!e)throw new Error("[VFX-JS] Failed to create framebuffer");return e}#n(){return this.#e&&this.#e.version!==this.#i?!0:this.members.some((e,t)=>e.version!==this.#r[t])}#a(){let e=this.gl;e.bindFramebuffer(e.FRAMEBUFFER,this.fbo);let t=[];this.members.forEach((i,s)=>{i.attachColorTo(s),t.push(e.COLOR_ATTACHMENT0+s)}),this.#e?.attachDepthTo(),e.drawBuffers(t),this.#r=this.members.map(i=>i.version),this.#i=this.#e?.version??-1}};var D=class{x=0;y=0;constructor(e=0,t=0){this.x=e,this.y=t}set(e,t){return this.x=e,this.y=t,this}},O=class{x=0;y=0;z=0;w=0;constructor(e=0,t=0,i=0,s=0){this.x=e,this.y=t,this.z=i,this.w=s}set(e,t,i,s){return this.x=e,this.y=t,this.z=i,this.w=s,this}};function vt(r){return/#version\s+300\s+es\b/.test(r)?"300 es":/#version\s+100\b/.test(r)||/\bgl_FragColor\b|\btexture2D\b|\bvarying\b|\battribute\b/.test(r)?"100":"300 es"}var Z=class{gl;program;#t;#e;#r;#i;#s=new Map;constructor(e,t,i,s){this.#t=e,this.gl=e.gl,this.#e=t,this.#r=i,this.#i=s??vt(i),this.#n(),e.addResource(this)}get glslVersion(){return this.#i}#n(){let e=this.gl,t=Yt(e,e.VERTEX_SHADER,jt(this.#e,this.#i)),i=Yt(e,e.FRAGMENT_SHADER,jt(this.#r,this.#i)),s=e.createProgram();if(!s)throw new Error("[VFX-JS] Failed to create program");if(e.attachShader(s,t),e.attachShader(s,i),e.bindAttribLocation(s,0,"position"),e.linkProgram(s),!e.getProgramParameter(s,e.LINK_STATUS)){let o=e.getProgramInfoLog(s)??"";throw e.deleteShader(t),e.deleteShader(i),e.deleteProgram(s),new Error(`[VFX-JS] Program link failed: ${o}`)}e.detachShader(s,t),e.detachShader(s,i),e.deleteShader(t),e.deleteShader(i),this.program=s,this.#s.clear();let n=e.getProgramParameter(s,e.ACTIVE_UNIFORMS);for(let o=0;o<n;o++){let a=e.getActiveUniform(s,o);if(!a)continue;let f=a.name.replace(/\[0\]$/,""),c=e.getUniformLocation(s,a.name);c&&this.#s.set(f,{location:c,type:a.type,size:a.size})}}restore(){this.#n()}use(){this.gl.useProgram(this.program)}hasUniform(e){return this.#s.has(e)}uploadUniforms(e){let t=this.gl,i=0;for(let[s,n]of this.#s){let o=e[s];if(!o)continue;let a=o.value;if(a!=null&&!Ci(a)){if(Ai(n.type)){a instanceof P&&(a.bind(i),t.uniform1i(n.location,i),i++);continue}a instanceof P||_i(t,n,a)}}}dispose(){this.#t.removeResource(this),this.gl.deleteProgram(this.program)}},Kt=!1;function Ci(r){return typeof r!="object"||!("__brand"in r)?!1:(Kt||(Kt=!0,console.warn("[VFX-JS] Texture uniforms work with `effect` only, not with `shader`. Ignoring the value.")),!0)}function Yt(r,e,t){let i=r.createShader(e);if(!i)throw new Error("[VFX-JS] Failed to create shader");if(r.shaderSource(i,t),r.compileShader(i),!r.getShaderParameter(i,r.COMPILE_STATUS)){let s=r.getShaderInfoLog(i)??"";throw r.deleteShader(i),new Error(`[VFX-JS] Shader compile failed: ${s}

${t}`)}return i}function jt(r,e){return r.replace(/^\s+/,"").startsWith("#version")||e==="100"?r:`#version 300 es
${r}`}function Ai(r){return r===35678||r===36298||r===36306||r===35682}var Qt=new Set;function _i(r,e,t){let i=e.location,s=e.size>1,n=t,o=t,a=t;switch(e.type){case r.FLOAT:s?r.uniform1fv(i,n):r.uniform1f(i,t);return;case r.FLOAT_VEC2:if(s)r.uniform2fv(i,n);else if(t instanceof D)r.uniform2f(i,t.x,t.y);else{let f=t;r.uniform2f(i,f[0],f[1])}return;case r.FLOAT_VEC3:if(s)r.uniform3fv(i,n);else{let f=t;r.uniform3f(i,f[0],f[1],f[2])}return;case r.FLOAT_VEC4:if(s)r.uniform4fv(i,n);else if(t instanceof O)r.uniform4f(i,t.x,t.y,t.z,t.w);else{let f=t;r.uniform4f(i,f[0],f[1],f[2],f[3])}return;case r.INT:s?r.uniform1iv(i,o):r.uniform1i(i,t);return;case r.INT_VEC2:if(s)r.uniform2iv(i,o);else{let f=t;r.uniform2i(i,f[0],f[1])}return;case r.INT_VEC3:if(s)r.uniform3iv(i,o);else{let f=t;r.uniform3i(i,f[0],f[1],f[2])}return;case r.INT_VEC4:if(s)r.uniform4iv(i,o);else{let f=t;r.uniform4i(i,f[0],f[1],f[2],f[3])}return;case r.BOOL:s?r.uniform1iv(i,o):r.uniform1i(i,t?1:0);return;case r.BOOL_VEC2:if(s)r.uniform2iv(i,o);else{let f=t;r.uniform2i(i,f[0]?1:0,f[1]?1:0)}return;case r.BOOL_VEC3:if(s)r.uniform3iv(i,o);else{let f=t;r.uniform3i(i,f[0]?1:0,f[1]?1:0,f[2]?1:0)}return;case r.BOOL_VEC4:if(s)r.uniform4iv(i,o);else{let f=t;r.uniform4i(i,f[0]?1:0,f[1]?1:0,f[2]?1:0,f[3]?1:0)}return;case r.FLOAT_MAT2:r.uniformMatrix2fv(i,!1,n);return;case r.FLOAT_MAT3:r.uniformMatrix3fv(i,!1,n);return;case r.FLOAT_MAT4:r.uniformMatrix4fv(i,!1,n);return;case r.UNSIGNED_INT:s?r.uniform1uiv(i,a):r.uniform1ui(i,t);return;case r.UNSIGNED_INT_VEC2:if(s)r.uniform2uiv(i,a);else{let f=t;r.uniform2ui(i,f[0],f[1])}return;case r.UNSIGNED_INT_VEC3:if(s)r.uniform3uiv(i,a);else{let f=t;r.uniform3ui(i,f[0],f[1],f[2])}return;case r.UNSIGNED_INT_VEC4:if(s)r.uniform4uiv(i,a);else{let f=t;r.uniform4ui(i,f[0],f[1],f[2],f[3])}return;default:Qt.has(e.type)||(Qt.add(e.type),console.warn(`[VFX-JS] Unsupported uniform type 0x${e.type.toString(16)}; skipping upload.`));return}}var ee=class{gl;program;uniforms;blend;constructor(e,t,i,s,n,o){this.gl=e.gl,this.program=new Z(e,t,i,o),this.uniforms=s,this.blend=n}dispose(){this.program.dispose()}};function Zt(r,e,t,i,s,n,o,a){let f=i?i.width/a:n,c=i?i.height/a:o,u=Math.max(0,s.x),l=Math.max(0,s.y),h=Math.min(f,s.x+s.w),d=Math.min(c,s.y+s.h),p=h-u,g=d-l;p<=0||g<=0||(r.bindFramebuffer(r.FRAMEBUFFER,i?i.fbo:null),r.viewport(Math.round(u*a),Math.round(l*a),Math.round(p*a),Math.round(g*a)),Pe(r,t.blend),t.program.use(),t.program.uploadUniforms(t.uniforms),e.draw())}function Pe(r,e){if(e==="none"){r.disable(r.BLEND);return}r.enable(r.BLEND),r.blendEquation(r.FUNC_ADD),e==="premultiplied"?r.blendFuncSeparate(r.ONE,r.ONE_MINUS_SRC_ALPHA,r.ONE,r.ONE_MINUS_SRC_ALPHA):e==="additive"?r.blendFuncSeparate(r.ONE,r.ONE,r.ONE,r.ONE):r.blendFuncSeparate(r.SRC_ALPHA,r.ONE_MINUS_SRC_ALPHA,r.ONE,r.ONE_MINUS_SRC_ALPHA)}function er(r,e){e.depthTest||e.depthWrite?(r.enable(r.DEPTH_TEST),r.depthFunc(e.depthTest?Mi(r,e.depthFunc):r.ALWAYS),r.depthMask(e.depthWrite)):r.disable(r.DEPTH_TEST),e.cull==="none"?r.disable(r.CULL_FACE):(r.enable(r.CULL_FACE),r.cullFace(e.cull==="front"?r.FRONT:r.BACK))}function tr(r){r.disable(r.DEPTH_TEST),r.disable(r.CULL_FACE),r.depthMask(!0),r.depthFunc(r.LESS),r.cullFace(r.BACK)}function Mi(r,e){switch(e){case"never":return r.NEVER;case"less":return r.LESS;case"equal":return r.EQUAL;case"lequal":return r.LEQUAL;case"greater":return r.GREATER;case"notequal":return r.NOTEQUAL;case"gequal":return r.GEQUAL;case"always":return r.ALWAYS}}var Ce=class{promise;#t;#e=null;#r=null;#i;#s=new Uint8Array(0);#n=0;#a=0;#c=!1;#f=!1;#l;#u;#h;constructor(e,t,i,s){this.#t=e,this.#l=s,this.promise=new Promise((n,o)=>{this.#u=n,this.#h=o});try{this.#p(t,i)}catch(n){this.cancel(n instanceof Error?n:new Error(String(n)))}}get settled(){return this.#f}cancel(e){this.#f||(this.#v(),this.#h(e))}#p(e,t){let i=this.#t,{width:s,height:n,float:o}=e,a=s*n*4;this.#s=o?new Float32Array(a):new Uint8Array(a),this.#n=s*4,this.#a=n,this.#c=t?.flipY??!1;let f=i.getParameter(i.DRAW_FRAMEBUFFER_BINDING),c=i.getParameter(i.READ_FRAMEBUFFER_BINDING),u=i.getParameter(i.PIXEL_PACK_BUFFER_BINDING);e.resolveColor();let l=i.createBuffer();if(!l)throw new Error("[VFX-JS] readPixels() could not create a buffer.");if(this.#e=l,i.bindBuffer(i.PIXEL_PACK_BUFFER,l),i.bufferData(i.PIXEL_PACK_BUFFER,a*(o?4:1),i.STREAM_READ),i.bindFramebuffer(i.READ_FRAMEBUFFER,e.resolveFbo??e.fbo),i.readPixels(0,0,s,n,i.RGBA,o?i.FLOAT:i.UNSIGNED_BYTE,0),i.bindBuffer(i.PIXEL_PACK_BUFFER,u),i.bindFramebuffer(i.DRAW_FRAMEBUFFER,f),i.bindFramebuffer(i.READ_FRAMEBUFFER,c),this.#r=i.fenceSync(i.SYNC_GPU_COMMANDS_COMPLETE,0),!this.#r)throw new Error("[VFX-JS] readPixels() could not create a fence.");i.flush(),this.#w()}#w(){this.#i=setTimeout(()=>this.#E(),4)}#E(){if(this.#i=void 0,this.#f)return;let e=this.#t,t=this.#r,i=t?e.getSyncParameter(t,e.SYNC_STATUS):null;if(i===e.UNSIGNALED){this.#w();return}if(i!==e.SIGNALED){this.cancel(new Error("[VFX-JS] readPixels() lost its fence."));return}let s=this.#s,n=e.getParameter(e.PIXEL_PACK_BUFFER_BINDING);e.bindBuffer(e.PIXEL_PACK_BUFFER,this.#e),e.getBufferSubData(e.PIXEL_PACK_BUFFER,0,s),e.bindBuffer(e.PIXEL_PACK_BUFFER,n),this.#c&&Ii(s,this.#n,this.#a),this.#v(),this.#u(s)}#v(){this.#f=!0,this.#i!==void 0&&(clearTimeout(this.#i),this.#i=void 0);let e=this.#t;this.#r&&(e.deleteSync(this.#r),this.#r=null),this.#e&&(e.deleteBuffer(this.#e),this.#e=null),this.#l(this)}};function Ii(r,e,t){let i=r.slice(0,e);for(let s=0,n=t-1;s<n;s++,n--){let o=s*e,a=n*e;i.set(r.subarray(o,o+e)),r.copyWithin(o,a,a+e),r.set(i,a)}}var sr=Symbol.for("@vfx-js/effect.resolve-texture"),nr=Symbol.for("@vfx-js/effect.resolve-rt");function Ui(r){return r[sr]()}function te(r){return r[nr]}function Li(r){return Array.isArray(r)}var rr=new WeakMap,Bi=0;function Di(r){let e=rr.get(r);return e===void 0&&(e=Bi++,rr.set(r,e)),e}var Vi=`#version 300 es
precision highp float;
in vec3 position;
out vec2 uv;
out vec2 uvContent;
out vec2 uvSrc;
uniform vec4 contentRectUv;
uniform vec4 srcRectUv;
void main() {
    vec2 bufferUV = position.xy * 0.5 + 0.5;
    uv = bufferUV;
    uvContent = (bufferUV - contentRectUv.xy) / contentRectUv.zw;
    uvSrc = srcRectUv.xy + uvContent * srcRectUv.zw;
    gl_Position = vec4(position, 1.0);
}
`,ki=`
precision highp float;
attribute vec3 position;
varying vec2 uv;
varying vec2 uvContent;
varying vec2 uvSrc;
uniform vec4 contentRectUv;
uniform vec4 srcRectUv;
void main() {
    vec2 bufferUV = position.xy * 0.5 + 0.5;
    uv = bufferUV;
    uvContent = (bufferUV - contentRectUv.xy) / contentRectUv.zw;
    uvSrc = srcRectUv.xy + uvContent * srcRectUv.zw;
    gl_Position = vec4(position, 1.0);
}
`,zi=`#version 300 es
precision highp float;
in vec2 uv;
out vec4 outColor;
uniform sampler2D src;
void main() {
    outColor = texture(src, uv);
}
`,Oi=`
precision highp float;
varying vec2 uv;
uniform sampler2D src;
void main() {
    gl_FragColor = texture2D(src, uv);
}
`,Ni=`#version 300 es
precision highp float;
in vec2 uvSrc;
out vec4 outColor;
uniform sampler2D src;
void main() {
    bool inside = all(greaterThanEqual(uvSrc, vec2(0.0))) && all(lessThanEqual(uvSrc, vec2(1.0)));
    outColor = inside ? texture(src, uvSrc) : vec4(0.0);
}
`,Hi=`
precision highp float;
varying vec2 uvSrc;
uniform sampler2D src;
void main() {
    bool inside = all(greaterThanEqual(uvSrc, vec2(0.0))) && all(lessThanEqual(uvSrc, vec2(1.0)));
    gl_FragColor = inside ? texture2D(src, uvSrc) : vec4(0.0);
}
`,Ae=class{#t;#e;#r;#i;#s;#n=[];#a=[];#c=[];#f=[];#l=new Set;#u=null;#h="init";#p=!1;#w=!1;#E=!1;#v=new Set;#x;#o;#d=new Map;#g;#m;constructor(e,t,i,s,n,o){this.#t=e,this.#e=e.gl,this.#r=i,this.#i=o,this.#s=new Se(e,t),this.#g={outputBufferW:1,outputBufferH:1,canvasBufferSize:[1,1],outputViewport:{x:0,y:0,w:1,h:1},elementBufferW:1,elementBufferH:1,contentRectUv:[0,0,1,1],srcRectUv:[0,0,1,1]};let f={time:0,deltaTime:0,pixelRatio:i,resolution:[1,1],mouse:[0,0],mouseViewport:[0,0],intersection:0,enterTime:0,leaveTime:0,enterProgress:0,leaveProgress:0,src:s,target:null,uniforms:{},vfxProps:n,dims:{element:[1,1],elementPixel:[1,1],canvas:[1,1],canvasPixel:[1,1],pixelRatio:i,contentRect:[0,0,1,1],srcRect:[0,0,1,1],canvasRect:[0,0,1,1]},quad:Re,gl:this.#e,createRenderTarget:c=>this.#S(c),releaseGeometry:c=>this.#s.release(c),wrapTexture:(c,u)=>this.#B(c,u),draw:c=>this.#C(c),blit:(c,u,l)=>this.#R(c,u,l),clear:(c,u)=>this.#A(c,u),readPixels:(c,u)=>this.#y(c,u),resetState:()=>this.#D(),onContextRestored:c=>{let u=this.#t.onContextRestored(c);return this.#f.push(u),u}};this.#m=f}get ctx(){return this.#m}setPhase(e){this.#h=e}setFrameDims(e){this.#g=e,this.#m.resolution=[e.canvasBufferSize[0],e.canvasBufferSize[1]];for(let t of this.#c)t.resolver.resize?.(e.outputBufferW,e.outputBufferH)}setEffectDims(e){this.#m.dims=e}setFrameState(e){let t=this.#m;t.time=e.time,t.deltaTime=e.deltaTime,t.mouse=e.mouse,t.mouseViewport=e.mouseViewport,t.intersection=e.intersection,t.enterTime=e.enterTime,t.leaveTime=e.leaveTime,t.enterProgress=e.enterProgress,t.leaveProgress=e.leaveProgress,t.uniforms=e.uniforms}setSrc(e){this.#m.src=e}setOutput(e){this.#m.target=e}passthroughCopy(e,t,i){let s=this.#h;this.#h="render";let n=this.#m.target;this.#m.target=t;try{let o=this.#g.outputViewport;this.#g.outputViewport={...i};let f=this.#m.vfxProps.glslVersion==="100"?Oi:zi;this.#z({frag:f,uniforms:{src:e},target:t}),this.#g.outputViewport=o}finally{this.#m.target=n,this.#h=s}}clearRt(e){let t=this.#e,i=te(e);t.bindFramebuffer(t.FRAMEBUFFER,i.getWriteFbo().fbo),t.viewport(0,0,e.width,e.height),t.clearColor(0,0,0,0),t.disable(t.SCISSOR_TEST),t.clear(t.COLOR_BUFFER_BIT),t.bindFramebuffer(t.FRAMEBUFFER,null)}#S(e){let t=e?.persistent??!1,i=e?.float??!1,s=ir(e?.wrap),n=e?.filter,o=e?.mipmap??!1,a=o!==!1,f=o===!0,c=e?.depth??!1,u=this.#_(e?.samples),l=e?.size,h=l?l[0]:this.#g.outputBufferW,d=l?l[1]:this.#g.outputBufferH,p,g,x;if(t){let y=l?1:this.#r,b=l?h:h/y,S=l?d:d/y,E=new N(this.#t,b,S,y,i,{wrap:s,filter:n,mipmap:a,depth:c,samples:u});p={getReadTexture:()=>(E.read.resolveColor(),E.read.texture),getWriteFbo:()=>E.target,getReadFbo:()=>E.read,getFramebuffers:()=>E.framebuffers,swap:()=>E.swap(),resize:l?void 0:(R,A)=>{E.resize(R/this.#r,A/this.#r)},dispose:()=>E.dispose()},a&&(p.regenerateMipmaps=()=>E.target.generateMipmaps(),p.mipmapAutoRegen=f),c&&(p.getDepthTexture=()=>(E.read.resolveDepth(),E.read.depthTexture)),g=()=>E.target.width,x=()=>E.target.height}else{let y=new z(this.#t,h,d,{float:i,wrap:s,filter:n,mipmap:a,depth:c,samples:u});p={getReadTexture:()=>(y.resolveColor(),y.texture),getWriteFbo:()=>y,getReadFbo:()=>y,getFramebuffers:()=>[y],resize:l?void 0:(S,E)=>y.setSize(S,E),dispose:()=>y.dispose()},a&&(p.regenerateMipmaps=()=>y.generateMipmaps(),p.mipmapAutoRegen=f);let b=y.depthTexture;b&&(p.getDepthTexture=()=>(y.resolveDepth(),b)),g=()=>y.width,x=()=>y.height}let m,w=or(p,g,x,()=>this.#P(m));return m={handle:w,resolver:p},this.#a.push(m),l||this.#c.push(m),w}#_(e){return e===void 0||e===1||e===4?e??1:(this.#E||(this.#E=!0,console.warn("[VFX-JS] createRenderTarget() samples must be 1 or 4; using 1.")),1)}#P(e){let t=this.#a.indexOf(e);if(t<0)return;this.#a.splice(t,1);let i=this.#c.indexOf(e);i>=0&&this.#c.splice(i,1);let s=e.resolver.getFramebuffers?.()??[];for(let[n,o]of this.#d)o.members.some(a=>s.includes(a))&&(o.dispose(),this.#d.delete(n));e.resolver.dispose?.()}#y(e,t){if(this.#h==="disposed")return Promise.reject(new Error("[VFX-JS] readPixels() was called after the effect was disposed."));if(this.#t.isContextLost)return Promise.reject(new Error("[VFX-JS] readPixels() was called while the WebGL context is lost."));this.#u??=this.#t.onContextLost(()=>this.#I("[VFX-JS] readPixels() was cancelled: the WebGL context was lost."));let i=te(e).getReadFbo(),s=new Ce(this.#e,i,t,n=>this.#l.delete(n));return s.settled||this.#l.add(s),s.promise}#I(e){let t=[...this.#l];this.#l.clear();for(let i of t)i.cancel(new Error(e))}#B(e,t){let i=ir(t?.wrap),s=t?.filter,n,o,a,f=null,c=Xi(e);if(c){if(!t?.size)throw new Error("[VFX-JS] wrapTexture(WebGLTexture) requires opts.size");let[d,p]=t.size;n=new P(this.#t,void 0,{autoRegister:!1,externalHandle:e}),o=()=>d,a=()=>p}else{let d=e;n=new P(this.#t,d);let p=t?.size,g=v=>{if(p)return v==="w"?p[0]:p[1];if(typeof HTMLImageElement<"u"&&d instanceof HTMLImageElement)return v==="w"?d.naturalWidth:d.naturalHeight;if(typeof HTMLVideoElement<"u"&&d instanceof HTMLVideoElement)return v==="w"?d.videoWidth:d.videoHeight;let w=d;return v==="w"?w.width:w.height};o=()=>g("w"),a=()=>g("h");let x=typeof HTMLVideoElement<"u"&&d instanceof HTMLVideoElement||typeof HTMLCanvasElement<"u"&&d instanceof HTMLCanvasElement||typeof OffscreenCanvas<"u"&&d instanceof OffscreenCanvas;(t?.autoUpdate??x)&&(f=()=>{n.needsUpdate=!0})}n.wrapS=i[0],n.wrapT=i[1],s!==void 0&&(n.minFilter=s,n.magFilter=s),this.#n.push(n),f&&this.#b.push(f);let u=!1;return k(()=>n,o,a,()=>{if(u)return;u=!0;let d=this.#n.indexOf(n);if(d!==-1&&this.#n.splice(d,1),f){let p=this.#b.indexOf(f);p!==-1&&this.#b.splice(p,1)}n.dispose()},c?void 0:()=>{u||(n.needsUpdate=!0)})}#b=[];tickAutoUpdates(){for(let e of this.#b)e()}#C(e){if(this.#h!=="render"){this.#h==="update"&&!this.#p&&(this.#p=!0,console.warn("[VFX-JS] ctx.draw() called in update(); ignored. Move draws to render()."));return}this.#z(e)}#R(e,t,i){if(this.#h!=="render"){this.#h==="update"&&!this.#p&&(this.#p=!0,console.warn("[VFX-JS] ctx.blit() called in update(); ignored. Move draws to render()."));return}let s=this.#m.vfxProps.glslVersion==="100"?Hi:Ni;this.#z({frag:s,uniforms:{src:e},target:t,blend:i?.blend,swap:i?.swap})}#A(e,t){if(this.#h!=="render"){this.#h==="update"&&!this.#p&&(this.#p=!0,console.warn("[VFX-JS] ctx.clear() called in update(); ignored. Move draws to render()."));return}let i=this.#e,s=this.#m.target,n=e??s,o=n===null||n===s,a=n===null?null:te(n),f=!o&&!!a?.getDepthTexture,c=t?.color??!0,u=(t?.depth??!0)&&f;if(!c&&!u)return;let l=0;if(c&&(i.clearColor(0,0,0,0),l|=i.COLOR_BUFFER_BIT),u&&(i.clearDepth(1),l|=i.DEPTH_BUFFER_BIT),o||a===null){let d=a===null?null:a.getWriteFbo().fbo,p=this.#g.outputViewport;i.bindFramebuffer(i.FRAMEBUFFER,d),i.enable(i.SCISSOR_TEST),i.scissor(p.x,p.y,p.w,p.h),i.clear(l),a?.getWriteFbo().markDirty(),i.disable(i.SCISSOR_TEST),i.bindFramebuffer(i.FRAMEBUFFER,null);return}i.disable(i.SCISSOR_TEST);let h=()=>{let d=a.getWriteFbo();i.bindFramebuffer(i.FRAMEBUFFER,d.fbo),i.clear(l),d.markDirty()};h(),a.swap&&(a.swap(),h(),a.swap()),i.bindFramebuffer(i.FRAMEBUFFER,null)}#D(){if(this.#h==="disposed"||this.#t.isContextLost)return;let e=this.#e;e.bindFramebuffer(e.FRAMEBUFFER,null),e.drawBuffers([e.BACK]),e.readBuffer(e.BACK),e.viewport(0,0,e.drawingBufferWidth,e.drawingBufferHeight),e.disable(e.DEPTH_TEST),e.disable(e.CULL_FACE),e.disable(e.STENCIL_TEST),e.disable(e.SCISSOR_TEST),e.disable(e.BLEND),e.disable(e.POLYGON_OFFSET_FILL),e.disable(e.RASTERIZER_DISCARD),e.disable(e.SAMPLE_ALPHA_TO_COVERAGE),e.disable(e.SAMPLE_COVERAGE),e.depthMask(!0),e.clearColor(0,0,0,0),e.depthFunc(e.LESS),e.colorMask(!0,!0,!0,!0),e.stencilMask(4294967295),e.frontFace(e.CCW),e.cullFace(e.BACK),e.useProgram(null),e.bindVertexArray(null),e.bindTransformFeedback(e.TRANSFORM_FEEDBACK,null),e.bindBuffer(e.ARRAY_BUFFER,null),e.bindBuffer(e.PIXEL_PACK_BUFFER,null),e.bindBuffer(e.PIXEL_UNPACK_BUFFER,null),e.bindBuffer(e.UNIFORM_BUFFER,null),e.bindBuffer(e.COPY_READ_BUFFER,null),e.bindBuffer(e.COPY_WRITE_BUFFER,null);let t=this.#U();for(let i=0;i<t;i++)e.bindSampler(i,null);e.activeTexture(e.TEXTURE0),e.pixelStorei(e.UNPACK_FLIP_Y_WEBGL,!1),e.pixelStorei(e.UNPACK_PREMULTIPLY_ALPHA_WEBGL,!1),e.pixelStorei(e.UNPACK_COLORSPACE_CONVERSION_WEBGL,e.BROWSER_DEFAULT_WEBGL),e.pixelStorei(e.UNPACK_ALIGNMENT,4),e.pixelStorei(e.UNPACK_ROW_LENGTH,0),e.pixelStorei(e.UNPACK_IMAGE_HEIGHT,0),e.pixelStorei(e.UNPACK_SKIP_PIXELS,0),e.pixelStorei(e.UNPACK_SKIP_ROWS,0),e.pixelStorei(e.UNPACK_SKIP_IMAGES,0),e.pixelStorei(e.PACK_ALIGNMENT,4),e.pixelStorei(e.PACK_ROW_LENGTH,0),e.pixelStorei(e.PACK_SKIP_PIXELS,0),e.pixelStorei(e.PACK_SKIP_ROWS,0)}#U(){if(this.#x===void 0){let e=this.#e,t=e.getParameter(e.MAX_COMBINED_TEXTURE_IMAGE_UNITS);this.#x=typeof t=="number"&&t>0?t:16}return this.#x}#V(){if(this.#o===void 0){let e=this.#e,t=e.getParameter(e.MAX_DRAW_BUFFERS);this.#o=typeof t=="number"&&t>0?t:4}return this.#o}#F(e,t){this.#v.has(e)||(this.#v.add(e),console.warn(t))}#k(e){let t=e.vert??(this.#m.vfxProps.glslVersion==="100"?ki:Vi);return this.#i.get(t,e.frag,this.#m.vfxProps.glslVersion)}#z(e){let t=e.target;Li(t)?t.length===1&&t[0]?this.#H(e,t[0]):this.#W(e,t):this.#H(e,t)}#H(e,t){let i=this.#e,s=this.#k(e),n=this.#m.target,o=t??n,a=o===null||o===n,f=this.#X(e.uniforms),c=null,u,l,h,d,p,g,x=!1;if(o===null)u=this.#g.outputViewport.x,l=this.#g.outputViewport.y,h=this.#g.outputViewport.w,d=this.#g.outputViewport.h;else{let v=te(o);c=v.getWriteFbo(),a?(u=this.#g.outputViewport.x,l=this.#g.outputViewport.y,h=this.#g.outputViewport.w,d=this.#g.outputViewport.h):(u=0,l=0,h=o.width,d=o.height),p=v.swap,x=!a&&!!v.getDepthTexture,v.mipmapAutoRegen&&(g=v.regenerateMipmaps)}i.bindFramebuffer(i.FRAMEBUFFER,c?c.fbo:null),i.viewport(u,l,h,d),i.disable(i.SCISSOR_TEST);let m=e.blend??(o===null?"premultiplied":"none");Pe(i,m),this.#O(e,s,f,x),c?.markDirty(),g?.(),p&&e.swap!==!1&&p()}#W(e,t){let i=this.#T(t);if(!i)return;let s=this.#k(e);if(s.glslVersion==="100"){this.#F("glsl100","[VFX-JS] ctx.draw() with several targets needs a GLSL 300 es shader; draw skipped.");return}let n=this.#e,o=this.#X(e.uniforms),a=i.map(d=>d.getWriteFbo()),f=i.flatMap((d,p)=>d.getDepthTexture?[p]:[]),c=e.depthTest??!1,u=c||(e.depthWrite??c);f.length>1&&u&&this.#F("depths","[VFX-JS] ctx.draw() got several targets with depth; using the first one's depth.");let l=f.length>0?a[f[0]]:null,h=this.#L(a,l);h.bind(),n.viewport(0,0,h.width,h.height),n.disable(n.SCISSOR_TEST),Pe(n,e.blend??"none"),this.#O(e,s,o,l!==null);for(let d of a)d.markDirty();for(let d of i)d.mipmapAutoRegen&&d.regenerateMipmaps?.();if(e.swap!==!1)for(let d of i)d.swap?.()}#T(e){if(e.length===0)return this.#F("empty","[VFX-JS] ctx.draw() got an empty target array; draw skipped."),null;if(e.some(a=>!a))return this.#F("null","[VFX-JS] ctx.draw() target array can't contain null; draw skipped."),null;let t=this.#m.target;if(t&&e.includes(t))return this.#F("stageOutput","[VFX-JS] ctx.draw() target array can't contain ctx.target; draw skipped."),null;if(new Set(e).size!==e.length)return this.#F("duplicate","[VFX-JS] ctx.draw() target array has the same target twice; draw skipped."),null;let i=e.map(te),s=i.map(a=>a.getWriteFbo()),n=s[0];if(s.some(a=>a.width!==n.width||a.height!==n.height))return this.#F("size","[VFX-JS] ctx.draw() targets in an array must have the same size; draw skipped."),null;if(s.some(a=>a.samples!==n.samples))return this.#F("samples","[VFX-JS] ctx.draw() targets in an array must have the same samples; draw skipped."),null;let o=this.#V();return e.length>o?(this.#F("count",`[VFX-JS] ctx.draw() got ${e.length} targets, but this GPU takes at most ${o}; draw skipped.`),null):i}#L(e,t){let i=e.map(n=>Di(n)).join(","),s=this.#d.get(i);return s||(s=new Fe(this.#t,e,t),this.#d.set(i,s)),s}#O(e,t,i,s){let n=this.#e,o=this.#N(e,s);t.use(),t.uploadUniforms(i);let a=e.geometry??Re,f=qt(a)?this.#s.quad:this.#s.resolve(a,t);o&&er(n,o),f.draw(),o&&tr(n)}#N(e,t){let i=e.depthTest??!1,s=e.depthWrite??i,n=e.cull??"none";return(i||s)&&!t&&(this.#w||(this.#w=!0,console.warn("[VFX-JS] ctx.draw() depthTest / depthWrite needs a target created with depth: true; ignored.")),i=!1,s=!1),!i&&!s&&n==="none"?null:{depthTest:i,depthWrite:s,depthFunc:e.depthFunc??"lequal",cull:n}}#X(e){let t={};if(t.contentRectUv={value:this.#g.contentRectUv},t.srcRectUv={value:this.#g.srcRectUv},!e)return t;for(let[i,s]of Object.entries(e))t[i]=Wi(s,this.#e);return t}dispose(){this.#h="disposed",this.#I("[VFX-JS] readPixels() was cancelled: the effect was disposed."),this.#u?.(),this.#u=null;for(let e of this.#f)e();this.#f=[];for(let e of this.#d.values())e.dispose();this.#d.clear();for(let e of this.#a)e.resolver.dispose?.();this.#a=[],this.#c=[];for(let e of this.#n)e.dispose();this.#n=[],this.#s.dispose(),this.#b=[]}};function Xi(r){let e=globalThis.WebGLTexture;if(e&&typeof e=="function"&&r instanceof e)return!0;let t=r;return t.width===void 0&&t.naturalWidth===void 0&&t.videoWidth===void 0}function ir(r){return r===void 0?["clamp","clamp"]:typeof r=="string"?[r,r]:[r[0],r[1]]}function Wi(r,e){if(typeof r=="object"&&r!==null&&"__brand"in r){if(r.__brand==="EffectRenderTarget")return{value:te(r).getReadTexture()};let t=Ui(r);if(t&&t.gl!==e)throw new Error("[VFX-JS] This texture belongs to another VFX instance.");return{value:t}}return{value:r}}function k(r,e,t,i,s){let n={__brand:"EffectTexture",get width(){return e()},get height(){return t()},dispose(){i?.()},update(){s?.()}};return Object.defineProperty(n,sr,{value:r}),n}function or(r,e,t,i){let s={__brand:"EffectRenderTarget",get width(){return e()},get height(){return t()},dispose:i??(()=>{}),generateMipmaps:()=>r.regenerateMipmaps?.()};return r.getDepthTexture&&(s.depthTexture=k(r.getDepthTexture,e,t)),Object.defineProperty(s,nr,{value:r}),s}function _e(r){return or({getReadTexture:()=>r.texture,getWriteFbo:()=>r,getReadFbo:()=>r},()=>r.width,()=>r.height)}var Gi={supportsHtmlInCanvas:Q,wrapElement:be,unwrapElement:fe,requestCapture:we,releaseFirstCapture:xe,dom2canvas:q,nextFrame:()=>new Promise(r=>requestAnimationFrame(()=>r()))},$i=1e3;function xt(r){let e=r.getBoundingClientRect();return e.width===0&&e.height===0&&r.getClientRects().length===0?null:e}async function fr(r,e,t,i,s){let n={width:0,height:0},o=await Ji(r,e,t,n,s);try{r.uploadTexture(n.texture)}catch(g){throw o.dispose(),n.texture.dispose(),g}let a=!1,f=!1,c={x:0,y:0,width:0,height:0},u=!1,l=()=>{let g=o.inBox?.()===!1?null:xt(o.box);u=g!==null,g&&(c.x=g.left,c.y=g.top,o.sizeFollowsBox&&(n.width=g.width,n.height=g.height),c.width=n.width,c.height=n.height)},h=()=>a?Promise.resolve(!1):o.update(),p={texture:k(()=>a?(f||(f=!0,console.warn("[VFX-JS] This capture is disposed.")),r.emptyTexture):n.texture,()=>a?0:r.textureSize(n.texture,"w"),()=>a?0:r.textureSize(n.texture,"h"),void 0,()=>{h().catch(g=>console.error(g))}),get rect(){return u?c:null},update:h,dispose(){a||(a=!0,o.dispose(),n.texture.dispose(),i?.())}};return l(),{capture:p,tick(){a||(l(),o.uploadEveryFrame&&(n.texture.needsUpdate=!0))},resize(){a||o.resize?.()}}}function Ji(r,e,t,i,s){let n={...Gi,...r.dom};if(e instanceof HTMLImageElement||e instanceof HTMLVideoElement||e instanceof HTMLCanvasElement)return ji(r,e,t,i,s);let o=e.getBoundingClientRect();return e.getClientRects().length===0||o.width===0||o.height===0?Promise.reject(new Error("[VFX-JS] capture() needs an element with a size.")):n.supportsHtmlInCanvas()?Qi(r,n,e,t,i,s):Zi(r,n,e,t,i)}function Me(){return new Error("[VFX-JS] capture() was aborted.")}function cr(r,e){return e?e.aborted?Promise.reject(Me()):new Promise((t,i)=>{let s=()=>i(Me());e.addEventListener("abort",s,{once:!0}),r.then(t,i).finally(()=>e.removeEventListener("abort",s))}):r}function qi(r){if(r.error)return"failed to load";let e=r.querySelectorAll("source[src]");return!r.srcObject&&!r.src&&e.length===0?"has no source":r.preload==="none"&&r.paused&&!r.autoplay&&r.readyState===0?'is not loading (preload="none"). Call play() first':null}function Ki(r,e){let t=qi(r);if(t)return Promise.reject(new Error(`[VFX-JS] capture() got a video that ${t}.`));let i=r.querySelectorAll("source"),s=i[i.length-1];return new Promise((n,o)=>{let a=()=>{r.removeEventListener("canplay",f),r.removeEventListener("error",c),s?.removeEventListener("error",c),e?.removeEventListener("abort",u)},f=()=>{a(),n()},c=()=>{a(),o(new Error("[VFX-JS] capture() could not load the video."))},u=()=>{a(),o(Me())};if(e?.aborted){o(Me());return}r.addEventListener("canplay",f),r.addEventListener("error",c),s?.addEventListener("error",c),e?.addEventListener("abort",u)})}function ar(r,e){let t=e.getBoundingClientRect();r.width=t.width,r.height=t.height}function wt(r){let e=r.getBoundingClientRect();return[Math.ceil(e.width),Math.ceil(e.height)]}function Yi(r){return r instanceof HTMLImageElement?[r.naturalWidth,r.naturalHeight]:r instanceof HTMLVideoElement?[r.videoWidth,r.videoHeight]:[r.width,r.height]}async function ji(r,e,t,i,s){e instanceof HTMLImageElement?await cr(e.decode(),s):e instanceof HTMLVideoElement&&e.readyState<3&&await Ki(e,s);let[n,o]=Yi(e);if(n===0||o===0)throw new Error("[VFX-JS] capture() got a source with no pixels.");if(n>r.maxTextureSize||o>r.maxTextureSize)throw new Error(`[VFX-JS] capture() got a source larger than the max texture size (${r.maxTextureSize}px).`);i.texture=r.createTexture(e);let a=e.style.opacity;if(t.hide){let c=e instanceof HTMLVideoElement;e.style.setProperty("opacity",c?"0.0001":"0")}let f=()=>{t.hide&&(e.style.opacity=a)};return e instanceof HTMLImageElement?{box:e,sizeFollowsBox:!0,uploadEveryFrame:!1,async update(){return await e.decode(),i.texture.needsUpdate=!0,!0},dispose:f}:{box:e,sizeFollowsBox:!0,uploadEveryFrame:!0,update:()=>Promise.resolve(!0),dispose:f}}async function Qi(r,e,t,i,s,n){let o=t.parentNode,a,f;try{let c=e.wrapElement(t,{onCapture:u=>{s.texture=r.refreshTexture(s.texture,u),ar(s,a)},maxSize:r.maxTextureSize,keepDrawn:!i.hide,stillCover:i.hide?void 0:{zIndex:r.stillZIndex}},n);({canvas:a,initialCapture:f}=await cr(c,n))}catch(c){let u=t.parentNode;throw u!==o&&u instanceof HTMLCanvasElement&&e.unwrapElement(u,t),c}return s.texture=r.createTexture(f),ar(s,a),e.releaseFirstCapture(a,!i.hide),i.hide||await e.nextFrame(),{box:a,inBox:()=>t.parentNode===a,sizeFollowsBox:!1,uploadEveryFrame:!1,async update(){return await e.requestCapture(a,$i)??!1},dispose(){e.unwrapElement(a,t)}}}async function Zi(r,e,t,i,s){let n=t.style.opacity,o=n===""?1:Number.parseFloat(n),[a,f]=wt(t),c=await e.dom2canvas(t,o,void 0,r.maxTextureSize);if(c.width===0||c.height===0)throw new Error("[VFX-JS] capture() got an empty snapshot.");s.texture=r.createTexture(c),s.width=a,s.height=f,i.hide&&t.style.setProperty("opacity","0");let u=!1,l=null,h=null,d=async()=>{let g=s.texture.source,[x,m]=wt(t),v=await e.dom2canvas(t,o,g instanceof OffscreenCanvas?g:void 0,r.maxTextureSize);return u||v.width===0||v.height===0?!1:(s.texture=r.refreshTexture(s.texture,v),s.width=x,s.height=m,!0)},p=()=>u?Promise.resolve(!1):l?(h??=l.catch(()=>{}).then(()=>(h=null,p())),h):(l=d().finally(()=>{l=null}),l);return{box:t,sizeFollowsBox:!1,uploadEveryFrame:!1,update:p,resize(){let[g,x]=wt(t);(g!==s.width||x!==s.height)&&p().catch(m=>console.error(m))},dispose(){u=!0,i.hide&&(t.style.opacity=n)}}}function lr(r,e,t){let i=null,s=!1,n=k(()=>i,()=>i?t(i,"w"):0,()=>i?t(i,"h"):0);return{get texture(){return i?n:null},update(o){s||(i=i?e(i,o):r(o))},dispose(){s=!0,i?.dispose(),i=null}}}function ur(r,e,t,i={setupCapture:ye,teardownCapture:ae}){let s=!1;return i.setupCapture(r,{onCapture:n=>e.update(n),maxSize:t}).then(n=>{s||(r.getContext("2d")?.clearRect(0,0,r.width,r.height),e.update(n))},n=>console.error("[VFX-JS] live capture failed:",n)),{get texture(){return e.texture},dispose(){s||(s=!0,i.teardownCapture(r),e.dispose())}}}function hr(){try{return window.matchMedia("(prefers-reduced-motion: reduce)").matches}catch{return!1}}var es=r=>r*r*(3-2*r);function ts(r,e){return typeof r=="function"?r(e):r==="linear"?e:es(e)}var dr={t:0,x:0},Ie=class{enabled=!1;#t=null;#e=[0,0];#r=[];#i=!1;#s=null;#n=null;#a=dr;#c=null;#f=null;#l=null;#u(){let e=this.#f,t=this.#c;this.#f=null,this.#c=null;try{e?.()}finally{t?.()}}snapshot(){return this.#u(),this.#l=null,this.#s=null,this.enabled=!0,new Promise(e=>this.#r.push(e))}start(e){return this.#u(),this.#s=e,this.#f=e.onEnd??null,this.#n=null,this.#a=dr,this.#i=!1,this.enabled=this.#l!==null,new Promise(t=>{this.#c=t})}cancel(){this.#u(),this.#l=null,this.#s=null,this.#i=!1,this.enabled=!1,this.#h()}#h(){let e=this.#r;this.#r=[];for(let t of e)t()}setLiveSource(e){this.#l=e,e&&(this.#i||this.#s)&&(this.enabled=!0)}get frame(){let e=this.#t;return!e||!this.#i&&!this.#s?null:{from:e,progress:this.#a,holding:this.#s===null}}cut(){this.#s&&(this.#s=null,this.#u())}update(e){let t=this.#s;if(!t)return;this.#n===null&&(this.#n=e.time);let i=(e.time-this.#n)/t.duration;if(i>=1){this.#s=null,this.#u();return}let s=Math.max(i,0);this.#a={t:ts(t.ease,s),x:s}}#p(e){let[t,i]=e.dims.elementPixel;return(!this.#t||this.#e[0]!==t||this.#e[1]!==i)&&(this.#t?.dispose(),this.#t=e.createRenderTarget({size:[t,i]}),this.#e=[t,i]),this.#t}render(e){this.#r.length>0&&(e.blit(e.src,this.#p(e)),this.#i=!0,this.#h());let t=this.#l?.()??null;if(t&&(this.#i||this.#s)&&e.blit(t,this.#p(e)),this.#t&&this.#i){e.blit(this.#t);return}if(this.#l&&this.#s){e.blit(e.src);return}this.enabled=!1,e.blit(e.src)}dispose(){this.#l=null,this.#t=null,this.#e=[0,0],this.#u(),this.#h()}},Ue=class{effect;#t;#e=null;constructor(e,t){this.effect=e,this.#t=t}get enabled(){return this.#e!==null&&typeof this.effect.render=="function"&&this.effect.enabled!==!1}start(e){this.#e=e,this.effect.start?.(e)}end(){this.#e!==null&&(this.#e=null,this.effect.end?.())}#r(e){let t=this.#t.frame,i=this.#e;return!t||!i?null:{...e,from:t.from,progress:t.progress,holding:t.holding,reverse:i.reverse,run:i,cut:()=>this.#t.cut()}}init(e){return this.effect.init?.(e)}update(e){let t=this.#t.frame;if(!t||t.holding)return;let i=this.#r(e);i&&this.effect.update?.(i)}render(e){let t=this.#r(e);t&&this.effect.render?this.effect.render(t):e.blit(e.src)}outputRect(e){return this.#e?this.effect.outputRect?.(e):void 0}dispose(){this.effect.dispose?.()}};function rs(){let e=globalThis.navigation?.currentEntry;if(!(!e||e.index<0||!e.key))return{index:e.index,key:e.key}}function is(r=rs){let e=new Map,t;return{pick(i){let s=r();if(!s)return i;let n=t??s;t=s;let o=e.get(n.key);if(s.index<n.index&&o)return{...o,reverse:!0};let a=e.get(s.key);return s.index>n.index&&a?a:(e.set(s.key,i),i)}}}var pr=is();var Le=class{#t;#e;#r;#i=null;#s;#n=[];#a;#c=null;constructor(e,t){this.#t=e,this.#a=[t.scrollLeft,t.scrollTop];let i=t.parentElement??t,s=i.getBoundingClientRect(),n=document.createElement("canvas");n.inert=!0,n.setAttribute("aria-hidden","true"),n.setAttribute("data-vfx-keep-playing","");let o=n.style;o.setProperty("position","absolute"),o.setProperty("left","0px"),o.setProperty("top","0px"),o.setProperty("margin","0"),o.setProperty("padding","0"),o.setProperty("border","none"),o.setProperty("pointer-events","none");let a=t.cloneNode(!1);a.removeAttribute("id"),a.style.setProperty("margin","0"),a.style.setProperty("box-sizing","border-box"),a.style.setProperty("overflow","hidden"),n.append(a),j(n,a),i.parentNode&&i!==t?i.after(n):document.body.append(n);let f=n.getBoundingClientRect();o.setProperty("left",`${s.left-f.left}px`),o.setProperty("top",`${s.top-f.top}px`),getComputedStyle(a).display,this.#e=n,this.#r=a,this.#f(s.width,s.height),this.#s=e.freezeInside(n),i!==t&&typeof ResizeObserver<"u"&&(this.#c=new ResizeObserver(()=>{let{width:c,height:u}=i.getBoundingClientRect();this.#f(c,u)}),this.#c.observe(i))}#f(e,t){for(let i of[this.#e,this.#r])i.style.setProperty("width",`${e}px`),i.style.setProperty("height",`${t}px`)}get texture(){return this.#i?.texture??null}keep(e,t){for(let i of e){let s=i.parentNode;if(t){let n=s?document.createComment(""):null;n&&s?.insertBefore(n,i),this.#n.push({node:i,marker:n,onReturn:t})}oe(this.#r,i,null)}[this.#r.scrollLeft,this.#r.scrollTop]=this.#a,this.#i??=this.#t.captureLive(this.#e)}dispose(){let e=this.#n;this.#n=[];try{this.#i?.dispose(),this.#i=null;for(let{node:t,marker:i,onReturn:s}of e){let n=i?.parentNode;n&&oe(n,t,i),i?.remove();try{s(t)}catch(o){console.error("[VFX-JS] keepPlaying onReturn failed:",o)}}}finally{this.#c?.disconnect(),this.#e.remove(),this.#s()}}};function ss(r,e){let t=0,i;r?.addEventListener("navigate",n=>{let o=n;if(o.navigationType==="replace")return;let a=o.hasUAVisualTransition&&o.destination?.key;i=a?{id:++t,key:a}:void 0}),!r&&e&&e.addEventListener("popstate",n=>{i=n.hasUAVisualTransition?{id:++t,href:e.location.href}:void 0},!0);let s=()=>{i=void 0};return e?.addEventListener("pointerdown",s,!0),e?.addEventListener("keydown",s,!0),{current(){return i&&(i.key?r?.currentEntry?.key===i.key:e?.location.href===i.href)?i.id:void 0}}}var mr;function gr(){return mr??=ss(globalThis.navigation,typeof window>"u"?void 0:window),mr}var ns=.6,os=300,vr=1e3,as={keepPlaying:()=>{}},fs=r=>typeof r[Symbol.iterator]=="function";function yr(r,e){let t=e.transition!==void 0?e.params:r.params===void 0&&e.params===void 0?void 0:{...r.params,...e.params};return{transition:e.transition??r.transition,params:t,reverse:e.reverse??r.reverse,duration:e.duration??r.duration,overflow:e.overflow??r.overflow,ease:e.ease??r.ease,keepPlaying:e.keepPlaying??r.keepPlaying}}function wr(r,e={}){let t=yr(r,e);return{transition:t.transition??ue,params:t.params,reverse:t.reverse??!1,duration:t.duration??ns,overflow:t.overflow,ease:t.ease,keepPlaying:t.keepPlaying??!1}}var yt=r=>typeof r=="function";function cs(r,e){return Array.isArray(r)&&Array.isArray(e)?r.length===e.length&&r.every((t,i)=>t===e[i]):r===e}function ls(r,e){let t=r??{},i=e??{},s=Object.keys(t);return s.length===Object.keys(i).length&&s.every(n=>n in i&&cs(t[n],i[n]))}var Be=new WeakMap;function us(r){let e=r.getBoundingClientRect();return e.right>0&&e.bottom>0&&e.left<window.innerWidth&&e.top<window.innerHeight}function hs(r){return r.tagName==="IMG"?r.loading==="lazy"&&!us(r):r.preload==="none"}function ds(r,e,t=os){let i=[];for(let s of r.querySelectorAll("img, video")){let n=s.tagName==="IMG";!(n?s.complete:s.readyState>=2)&&!hs(s)&&i.push(new Promise(a=>{let f=()=>a();s.addEventListener(n?"load":"loadeddata",f,{once:!0}),s.addEventListener("error",f,{once:!0})}))}return e&&i.push(e),i.length===0?Promise.resolve():new Promise(s=>{let n=setTimeout(s,t),o=()=>{clearTimeout(n),s()};Promise.all(i).then(o,o)})}function xr(r,e){return new Promise((t,i)=>{let s=setTimeout(()=>t(!1),e);r.then(()=>{clearTimeout(s),t(!0)},n=>{clearTimeout(s),i(n)})})}var ps=()=>new Promise(r=>requestAnimationFrame(()=>r()));function ms(r,e){return r.length===e.length&&r.every((t,i)=>t===e[i])}var De=class{#t;#e;#r;#i;#s;#n;#a;#c;#f;#l=[];#u=[];#h=!1;#p=!1;#w=!1;#E=0;#v=null;#x=!1;#o=!1;#d=null;#g=[];#m=null;#S=null;#_=null;#P=null;#y;constructor(e,t,i={},s,n=new Ie,o=pr,a=gr(),f=c=>new Le(e,c)){this.#y=f,this.#f=s,this.#t=e,this.#e=t,this.#r=i,this.#i=n,this.#s=o,this.#n=a,this.#c=i.keepWrapped??!1}get running(){return this.#v!==null}show(e,t={}){this.#T();let i=this.#I(e),{remove:s=!1,...n}=t;if(!this.running&&this.#B(i))return Promise.resolve();let o=this.#r.slideSpec?.(i),a=o?yr(o,n):n;return this.#b(f=>{let c=Array.from(this.#e.children).filter(u=>u!==i&&!u.hidden);f.keepPlaying(c,u=>{s?u.remove():u.hidden=!0}),i.parentElement!==this.#e&&this.#e.append(i);for(let u of Array.from(this.#e.children))u!==i&&(s?u.remove():u.hidden=!0);i.hidden=!1},a)}#I(e){let t=this.#e,i=typeof e=="number"?t.children[e]:typeof e=="string"?t.querySelector(e):e;if(!i)throw new TypeError(`[VFX-JS] show(): no slide for ${e}.`);if(!(i.parentElement===t)&&(i.isConnected||t.contains(i)))throw new TypeError("[VFX-JS] show(): the slide must be a direct child of the container.");return i}#B(e){return e.parentElement!==this.#e||e.hidden?!1:Array.from(this.#e.children).every(t=>t===e||t.hidden)}run(e,t={}){let i=this.#x?void 0:this.#n.current();if(i!==void 0&&i!==this.#a)return this.#a=i,this.#b(async n=>{await e(n);let o=typeof t=="function"?t():t;this.#r.autoReverse&&this.#s.pick(o)},{duration:0});if(!this.#r.autoReverse)return this.#b(e,t);let s=typeof t=="function"?void 0:t.keepPlaying??this.#r.keepPlaying;return this.#b(e,()=>this.#s.pick(typeof t=="function"?t():t),s)}async#b(e,t,i){if(this.#x){await e(as);return}this.#T();let s=++this.#E;this.#v=s;try{await this.#C(s,e,t,i)}finally{this.#v===s&&(this.#v=null),this.#E===s&&(this.#T(s),this.#z(),this.#k(),this.#D())}}async#C(e,t,i,s){let n=()=>e===this.#E,o=!1,a={keepPlaying:(m,v)=>{o&&n()&&this.#W(e,m,v)}},f=!1,c=async()=>{f||(f=!0,await t(a))};if(this.#t.reducedMotion){await c(),typeof i=="function"&&i();return}let u=async()=>{this.#L(),this.#T(e),this.#i.cancel(),await c(),n()&&(this.#o&&this.#c&&await this.#t.update(this.#e),this.#N(e))},l=null;if(typeof i!="function"){if(l=this.#R(wr(this.#r,i)),!n())return c();if(l===null)return u()}this.#F();try{await this.#O(l?.slots??null,n,!0)}catch(m){return console.error("[VFX-JS] transition failed to wrap the element; cutting to the new content.",m),c()}if(!n())return c();this.#u.push(this.#t.lockSize(this.#e)),this.#u.push(this.#t.forceRender(this.#e));let h=await xr(this.#i.snapshot(),vr);if(!n())return c();if(!h){this.#V(),await c(),n()&&this.#N(e);return}l&&this.#U(e,l);let d;o=l?l.keepPlaying:s??this.#r.keepPlaying??!1;try{await c(),typeof i=="function"&&n()&&(d=i())}catch(m){throw n()&&(this.#L(),this.#T(e),this.#i.cancel(),this.#N(e)),m}finally{o=!1}if(!n())return;if(l===null){if(l=this.#R(wr(this.#r,d)),!n())return;if(l===null)return u();l.keepPlaying||this.#T(e);try{await this.#O(l.slots,n,!1)}catch(m){return console.error("[VFX-JS] transition failed to swap the effects; cutting to the new content.",m),u()}if(!n())return;this.#U(e,l)}this.#F();try{await this.#X()}catch(m){console.error("[VFX-JS] transition waitFor failed:",m)}if(!n()||(!await this.#t.updateInTime(this.#e)&&!this.#p&&(this.#p=!0,console.warn("[VFX-JS] transition: the new content was not captured in time; it may pop in during the run.")),!n())||(await ps(),!n()))return;let g=this.#i.start({duration:l.run.duration,ease:l.ease,onEnd:()=>{this.#L(e),this.#T(e)}}),x=await xr(g,l.run.duration*1e3+vr);n()&&(x||this.#V(),this.#N(e))}#R(e){if(e.duration<=0)return null;let t=e.transition;if(!yt(t)&&!this.#A(t))return null;let i,s;try{({transition:i,slots:s}=this.#H(t,e.params))}catch(f){return console.error(`[VFX-JS] transition "${t.name}" constructor failed; cutting to the new content.`,f),null}let n={reverse:e.reverse,duration:e.duration},o=e.overflow??i.overflow;o!==void 0&&(n.overflow=o);let a=e.ease??i.ease??"smoothstep";return{run:n,ease:a,slots:s,keepPlaying:e.keepPlaying}}#A(e){let t=Be.get(e);return t&&t!==this?(this.#w||(this.#w=!0,console.warn(`[VFX-JS] transition "${e.name??"unnamed"}" instance is running in another container; cutting to the new content. Pass the class to share it.`)),!1):(this.#S!==e&&this.#D(),Be.set(e,this),this.#S=e,!0)}#D(){let e=this.#S;this.#S=null,e&&Be.get(e)===this&&Be.delete(e)}#U(e,{run:t,slots:i}){this.#L(),this.#_={id:e,slots:i};for(let s of i)s.start(t)}#V(){this.#h||(this.#h=!0,console.warn("[VFX-JS] transition target did not render in time; cutting to the new content.")),this.#L(),this.#T(),this.#i.cancel()}cancel(){let e=++this.#E;this.#v=null,this.#L(),this.#T(),this.#i.cancel(),this.#z(),this.#k(),this.#D(),this.#N(e)}destroy(){this.#x||(this.#x=!0,this.cancel(),this.#m=null,this.#f?.())}#F(){this.#l.push(this.#t.freezeInside(this.#e))}#k(){let e=this.#u;this.#u=[];for(let t of e)t()}#z(){let e=this.#l;this.#l=[];for(let t of e)t()}#H(e,t){let i=this.#m;if(i?.key.source===e&&(!yt(e)||ls(i.key.params,t)))return i;let s=yt(e)?new e(t):e,n=[new Ue(s,this.#i)];return this.#m={key:{source:e,params:t},transition:s,slots:n},{transition:s,slots:n}}#W(e,t,i){let s=fs(t)?Array.from(t):[t];if(s.length!==0)try{if(this.#P?.id!==e){this.#T();let n=this.#y(this.#e);this.#P={id:e,from:n},this.#i.setLiveSource(()=>n.texture)}this.#P.from.keep(s,i)}catch(n){console.error("[VFX-JS] transition failed to keep the old content; using a snapshot.",n),this.#T(e)}}#T(e){let t=this.#P;!t||e!==void 0&&t.id!==e||(this.#P=null,this.#i.setLiveSource(null),t.from.dispose())}#L(e){let t=this.#_;if(t&&(e===void 0||t.id===e)){this.#_=null;for(let i of t.slots)i.end()}}async#O(e,t,i){if(this.#d&&await this.#d,!t())return;let s=e!==null?[this.#i,...e]:this.#o?this.#g:[this.#i];if(!this.#o){let n=this.#t.addHTMLWithStill(this.#e,{effect:s}).then(()=>{this.#o=!0,this.#g=s}).finally(()=>{this.#d=null});this.#d=n,await n;return}if(!ms(s,this.#g)){this.#g=s;let n=this.#t.updateEffects(this.#e,s).finally(()=>{this.#d=null});this.#d=n,await n}i&&await this.#t.update(this.#e)}#N(e){if(this.#c&&!this.#x)return;let t=()=>{e!==this.#E||!this.#o||(this.#o=!1,this.#g=[],this.#t.remove(this.#e))};this.#d?this.#d.then(t,()=>{}):t()}#X(){let e=this.#r.waitFor??"media";return e==="none"?Promise.resolve():e==="media"?ds(this.#e,document.fonts?.ready):e(this.#e)}};function br(r){let e=typeof window<"u"?window.devicePixelRatio:1,t;r.scrollPadding===void 0?t=[.1,.1]:r.scrollPadding===!1?t=[0,0]:Array.isArray(r.scrollPadding)?t=[r.scrollPadding[0]??.1,r.scrollPadding[1]??.1]:t=[r.scrollPadding,r.scrollPadding];let i;return r.postEffect===void 0?i=[]:Array.isArray(r.postEffect)?i=r.postEffect:i=[r.postEffect],{pixelRatio:r.pixelRatio??e,zIndex:r.zIndex??void 0,autoplay:r.autoplay??!0,fixedCanvas:r.scrollPadding===!1,scrollPadding:t,wrapper:r.wrapper,postEffects:i,preserveDrawingBuffer:r.preserveDrawingBuffer??!1,timeScale:r.timeScale??1}}var Ve=class{pass;uniforms;constructor(e){this.uniforms={src:{value:null},offset:{value:new D},resolution:{value:new D},viewport:{value:new O}},this.pass=new ee(e,ge,et,this.uniforms,"premultiplied")}setUniforms(e,t,i){this.uniforms.src.value=e,this.uniforms.resolution.value.set(i.w*t,i.h*t),this.uniforms.offset.value.set(i.x*t,i.y*t)}dispose(){this.pass.dispose()}};function Sr(r){return typeof r=="number"?{top:r,right:r,bottom:r,left:r}:Array.isArray(r)?{top:r[0],right:r[1],bottom:r[2],left:r[3]}:{top:r.top??0,right:r.right??0,bottom:r.bottom??0,left:r.left??0}}function K(r){return Sr(r)}var bt={top:0,right:0,bottom:0,left:0};function he(r){return Sr(r)}function ke(r){return{top:r.top,right:r.right,bottom:r.bottom,left:r.left}}function ze(r){return{top:r.top,left:r.left,right:r.left+Math.ceil(r.right-r.left),bottom:r.top+Math.ceil(r.bottom-r.top)}}function Oe(r,e){return{top:r.top-e.top,right:r.right+e.right,bottom:r.bottom+e.bottom,left:r.left-e.left}}function Er(r,e,t){return Math.min(Math.max(r,e),t)}function Rr(r,e){let[t,i,s,n]=r,[o,a,f,c]=e;return f<=0||c<=0?[0,0,1,1]:[(t-o)/f,(i-a)/c,s/f,n/c]}function Fr(r,e){let t=Tr(r.left,r.right,e.left,e.right),i=Tr(r.top,r.bottom,e.top,e.bottom);return t*i}function Tr(r,e,t,i){let s=Math.min(i-t,e-r);if(s<=0)return 0;let n=Er(t,r,e);return(Er(i,r,e)-n)/s}var de=class{#t;#e;#r;#i;#s;#n;#a;#c;#f=[];#l=[];#u;#h=new Set;#p=!1;#w;#E=K(0);#v=null;constructor(e,t,i,s,n,o,a,f){this.#t=e,this.#e=t,this.#r=i,this.#i=n,this.#s=f,this.#n=s,this.#u=o,this.#w=a,this.#a=s.map(()=>this.#o()),s.length===0&&(this.#v=this.#o()),this.#c=this.#x()}#x(){return this.#n.map((e,t)=>typeof e.render=="function"&&e.enabled!==!1?t:-1).filter(e=>e>=0)}get effects(){return this.#n}get hosts(){return this.#a}get renderingIndices(){return this.#c}get stages(){return this.#l}get hitTestPadBuffer(){return this.#E}async initAll(){for(let e=0;e<this.#n.length;e++){let t=this.#n[e],i=this.#a[e];i.setPhase("init");try{t.init&&await t.init(i.ctx)}catch(s){console.error(`[VFX-JS] effect[${e}].init() failed:`,s);for(let n=e-1;n>=0;n--)this.#d(n),this.#a[n].dispose();throw this.#a[e].dispose(),s}i.setPhase("update")}}run(e){if(this.#p||!e.isVisible)return;this.#c=this.#x();let t=this.#c.length;for(let i of this.#a)i.setFrameState({time:e.time,deltaTime:e.deltaTime,mouse:e.mouse,mouseViewport:e.mouseViewport,intersection:e.intersection,enterTime:e.enterTime,leaveTime:e.leaveTime,enterProgress:e.enterProgress,leaveProgress:e.leaveProgress,uniforms:e.resolvedUniforms});this.#g(e);for(let i=0;i<this.#a.length;i++)this.#a[i].setFrameDims(this.#I(i,e)),this.#a[i].setEffectDims(this.#_(i,e));for(let i=0;i<this.#n.length;i++){let s=this.#n[i];if(!s.update)continue;let n=this.#a[i];n.setPhase("update");try{s.update(n.ctx)}catch(o){let a=`${i}:update`;this.#h.has(a)||(this.#h.add(a),console.warn(`[VFX-JS] effect[${i}].update() threw; skipping this frame's update:`,o))}}if(t===0){(this.#v??this.#a[0]).passthroughCopy(this.#u,e.finalTarget,e.elementRectOnCanvasPx);return}for(let i=0;i<t;i++){let s=this.#c[i],n=this.#a[s],o=this.#n[s];if(!o.render)continue;n.setPhase("render"),n.tickAutoUpdates();let a=i===0?this.#u:this.#f[i-1].texHandle;n.setSrc(a);let f;i===t-1?f=e.finalTarget:(f=this.#f[i].rtHandle,n.clearRt(f)),n.setOutput(f);try{o.render(n.ctx)}catch(c){let u=`${s}:render`;this.#h.has(u)||(this.#h.add(u),console.warn(`[VFX-JS] effect[${s}].render() threw; falling back to passthrough:`,c));let l=this.#l[i].outputViewport;f===null?n.passthroughCopy(a,null,l):i===t-1?n.passthroughCopy(a,f,l):n.passthroughCopy(a,f,{x:0,y:0,w:f.width,h:f.height})}n.setPhase("update")}}dispose(){if(!this.#p){this.#p=!0;for(let e=this.#n.length-1;e>=0;e--)this.#d(e),this.#a[e].dispose();this.#v&&(this.#v.dispose(),this.#v=null);for(let e of this.#f)e.fb.dispose();this.#f=[],this.#l=[]}}async replaceEffects(e){if(this.#p)throw new Error("[VFX-JS] replaceEffects on disposed chain");let t=this.#n,i=this.#a,s=new Map;for(let a=0;a<t.length;a++)s.set(t[a],i[a]);let n=new Array(e.length),o=[];for(let a=0;a<e.length;a++){let f=e[a],c=s.get(f);if(c)n[a]=c,s.delete(f);else{let u=this.#o();n[a]=u,o.push({host:u,effect:f})}}for(let a=0;a<o.length;a++){let{host:f,effect:c}=o[a];f.setPhase("init");try{c.init&&await c.init(f.ctx),f.setPhase("update")}catch(u){console.error("[VFX-JS] replaceEffects: new effect init() failed:",u);for(let l=a-1;l>=0;l--){let h=o[l];if(h.effect.dispose)try{h.effect.dispose()}catch(d){console.error("[VFX-JS] dispose during init rollback threw:",d)}h.host.dispose()}throw f.dispose(),u}}for(let[a,f]of s){if(a.dispose)try{a.dispose()}catch(c){console.error("[VFX-JS] effect.dispose() threw during replaceEffects:",c)}f.dispose()}for(let a of this.#f)a.fb.dispose();this.#f=[],this.#l=[],e.length===0&&!this.#v?this.#v=this.#o():e.length>0&&this.#v&&(this.#v.dispose(),this.#v=null),this.#n=e,this.#a=n,this.#c=this.#x(),this.#h.clear()}#o(){return new Ae(this.#t,this.#e,this.#r,this.#u,this.#i,this.#s)}#d(e){let t=this.#n[e];if(t.dispose)try{t.dispose()}catch(i){console.error(`[VFX-JS] effect[${e}].dispose() threw:`,i)}}#g(e){let t=this.#c.length;if(this.#l=new Array(t),t===0)return;let i=this.#w?e.canvasBufferSize:e.elementBufferSize,s=[0,0,i[0],i[1]],n=this.#y(e),o=s;for(let l=0;l<t;l++){let h=this.#c[l],d=this.#n[h],p=l===t-1,x=this.#m(d,o,s,n,e)??o,m=[x[2],x[3]],v=Rr(s,x),w=p?{x:e.elementRectOnCanvasPx.x+x[0],y:e.elementRectOnCanvasPx.y+x[1],w:m[0],h:m[1]}:{x:0,y:0,w:m[0],h:m[1]};this.#l[l]={dstRect:x,dstBufferSize:m,contentRectUv:v,outputViewport:w},p||this.#P(l,m),o=x}let[a,f,c,u]=this.#l[t-1].dstRect;this.#E=K({top:Math.max(0,f+u-i[1]),right:Math.max(0,a+c-i[0]),bottom:Math.max(0,-f),left:Math.max(0,-a)})}#m(e,t,i,s,n){if(e.outputRect)return e.outputRect(this.#S(n,i,t,s))}#S(e,t,i,s){let n=e.canvasBufferSize[0]/e.canvasSize[0]||1;return{element:this.#w?e.canvasSize:e.elementSize,elementPixel:this.#w?e.canvasBufferSize:e.elementBufferSize,canvas:e.canvasSize,canvasPixel:e.canvasBufferSize,pixelRatio:n,contentRect:t,srcRect:i,canvasRect:s}}#_(e,t){let i=this.#w?t.canvasBufferSize:t.elementBufferSize,s=[0,0,i[0],i[1]],n=this.#y(t),o=this.#c.indexOf(e),a=o<=0?s:this.#l[o-1].dstRect;return this.#S(t,s,a,n)}#P(e,t){let i=this.#f[e];if(i&&i.fb.width===t[0]&&i.fb.height===t[1])return;i&&i.fb.dispose();let s=new z(this.#t,t[0],t[1]),n=_e(s),o=k(()=>s.texture,()=>s.width,()=>s.height);this.#f[e]={fb:s,rtHandle:n,texHandle:o,bufferSize:t}}#y(e){let[t,i]=e.canvasBufferSize;if(this.#w)return[0,0,t,i];let{x:s,y:n}=e.elementRectOnCanvasPx;return[-s,-n,t,i]}#I(e,t){let i=this.#c.indexOf(e),s,n,o,a,f;if(i<0)s=t.elementBufferSize[0],n=t.elementBufferSize[1],o={x:0,y:0,w:s,h:n},a=[0,0,1,1],f=[0,0,1,1];else{let c=this.#l[i];s=c.dstBufferSize[0],n=c.dstBufferSize[1],o=c.outputViewport,a=c.contentRectUv,f=i===0?[0,0,1,1]:this.#l[i-1].contentRectUv}return{outputBufferW:s,outputBufferH:n,canvasBufferSize:t.canvasBufferSize,outputViewport:o,elementBufferW:t.elementBufferSize[0],elementBufferH:t.elementBufferSize[1],contentRectUv:a,srcRectUv:f}}};var Ne=class{#t;#e=new Set;constructor(e){this.#t=e}freezeInside(e,t){let i={root:e,entries:[]};for(let n of t)n.frozen||!Pr(e,n.element)||(n.frozen=!0,i.entries.push({e:n,opacity:n.element.style.opacity}),this.#t.showPlain(n));this.#e.add(i);let s=!1;return()=>{if(!s){s=!0,this.#e.delete(i);for(let{e:n}of i.entries)n.frozen=!1;requestAnimationFrame(()=>{for(let{e:n,opacity:o}of i.entries)n.frozen||!this.#t.isRegistered(n)||this.#t.hidePlain(n,o)})}}}adopt(e,t){let i=this.#r(e.element);return i?(e.frozen=!0,i.entries.push({e,opacity:t??e.element.style.opacity}),!0):!1}#r(e){for(let t of this.#e)if(Pr(t.root,e))return t}};function Pr(r,e){return e!==r&&r.contains(e)}function G(r){this.data=r,this.pos=0}G.prototype.readByte=function(){return this.data[this.pos++]};G.prototype.peekByte=function(){return this.data[this.pos]};G.prototype.readBytes=function(r){return this.data.subarray(this.pos,this.pos+=r)};G.prototype.peekBytes=function(r){return this.data.subarray(this.pos,this.pos+r)};G.prototype.readString=function(r){for(var e="",t=0;t<r;t++)e+=String.fromCharCode(this.readByte());return e};G.prototype.readBitArray=function(){for(var r=[],e=this.readByte(),t=7;t>=0;t--)r.push(!!(e&1<<t));return r};G.prototype.readUnsigned=function(r){var e=this.readBytes(2);return r?(e[1]<<8)+e[0]:(e[0]<<8)+e[1]};var Cr=G;function pe(r){this.stream=new Cr(r),this.output={}}pe.prototype.parse=function(r){return this.parseParts(this.output,r),this.output};pe.prototype.parseParts=function(r,e){for(var t=0;t<e.length;t++){var i=e[t];this.parsePart(r,i)}};pe.prototype.parsePart=function(r,e){var t=e.label,i;if(!(e.requires&&!e.requires(this.stream,this.output,r)))if(e.loop){for(var s=[];e.loop(this.stream);){var n={};this.parseParts(n,e.parts),s.push(n)}r[t]=s}else e.parts?(i={},this.parseParts(i,e.parts),r[t]=i):e.parser?(i=e.parser(this.stream,this.output,r),e.skip||(r[t]=i)):e.bits&&(r[t]=this.parseBits(e.bits))};function gs(r){return r.reduce(function(e,t){return e*2+t},0)}pe.prototype.parseBits=function(r){var e={},t=this.stream.readBitArray();for(var i in r){var s=r[i];s.length?e[i]=gs(t.slice(s.index,s.index+s.length)):e[i]=t[s.index]}return e};var Ar=pe;var vs={readByte:function(){return function(r){return r.readByte()}},readBytes:function(r){return function(e){return e.readBytes(r)}},readString:function(r){return function(e){return e.readString(r)}},readUnsigned:function(r){return function(e){return e.readUnsigned(r)}},readArray:function(r,e){return function(t,i,s){for(var n=e(t,i,s),o=new Array(n),a=0;a<n;a++)o[a]=t.readBytes(r);return o}}},C=vs;var He={label:"blocks",parser:function(r){for(var e=[],t=0,i=0,s=r.readByte();s!==i;s=r.readByte())e.push(r.readBytes(s)),t+=s;var n=new Uint8Array(t);t=0;for(var o=0;o<e.length;o++)n.set(e[o],t),t+=e[o].length;return n}},ws={label:"gce",requires:function(r){var e=r.peekBytes(2);return e[0]===33&&e[1]===249},parts:[{label:"codes",parser:C.readBytes(2),skip:!0},{label:"byteSize",parser:C.readByte()},{label:"extras",bits:{future:{index:0,length:3},disposal:{index:3,length:3},userInput:{index:6},transparentColorGiven:{index:7}}},{label:"delay",parser:C.readUnsigned(!0)},{label:"transparentColorIndex",parser:C.readByte()},{label:"terminator",parser:C.readByte(),skip:!0}]},xs={label:"image",requires:function(r){var e=r.peekByte();return e===44},parts:[{label:"code",parser:C.readByte(),skip:!0},{label:"descriptor",parts:[{label:"left",parser:C.readUnsigned(!0)},{label:"top",parser:C.readUnsigned(!0)},{label:"width",parser:C.readUnsigned(!0)},{label:"height",parser:C.readUnsigned(!0)},{label:"lct",bits:{exists:{index:0},interlaced:{index:1},sort:{index:2},future:{index:3,length:2},size:{index:5,length:3}}}]},{label:"lct",requires:function(r,e,t){return t.descriptor.lct.exists},parser:C.readArray(3,function(r,e,t){return Math.pow(2,t.descriptor.lct.size+1)})},{label:"data",parts:[{label:"minCodeSize",parser:C.readByte()},He]}]},ys={label:"text",requires:function(r){var e=r.peekBytes(2);return e[0]===33&&e[1]===1},parts:[{label:"codes",parser:C.readBytes(2),skip:!0},{label:"blockSize",parser:C.readByte()},{label:"preData",parser:function(r,e,t){return r.readBytes(t.text.blockSize)}},He]},bs={label:"application",requires:function(r,e,t){var i=r.peekBytes(2);return i[0]===33&&i[1]===255},parts:[{label:"codes",parser:C.readBytes(2),skip:!0},{label:"blockSize",parser:C.readByte()},{label:"id",parser:function(r,e,t){return r.readString(t.blockSize)}},He]},Es={label:"comment",requires:function(r,e,t){var i=r.peekBytes(2);return i[0]===33&&i[1]===254},parts:[{label:"codes",parser:C.readBytes(2),skip:!0},He]},Ts={label:"frames",parts:[ws,bs,Es,xs,ys],loop:function(r){var e=r.peekByte();return e===33||e===44}},Ss=[{label:"header",parts:[{label:"signature",parser:C.readString(3)},{label:"version",parser:C.readString(3)}]},{label:"lsd",parts:[{label:"width",parser:C.readUnsigned(!0)},{label:"height",parser:C.readUnsigned(!0)},{label:"gct",bits:{exists:{index:0},resolution:{index:1,length:3},sort:{index:4},size:{index:5,length:3}}},{label:"backgroundColorIndex",parser:C.readByte()},{label:"pixelAspectRatio",parser:C.readByte()}]},{label:"gct",requires:function(r,e){return e.lsd.gct.exists},parser:C.readArray(3,function(r,e){return Math.pow(2,e.lsd.gct.size+1)})},Ts],_r=Ss;function Et(r){var e=new Uint8Array(r),t=new Ar(e);this.raw=t.parse(_r),this.raw.hasImages=!1;for(var i=0;i<this.raw.frames.length;i++)if(this.raw.frames[i].image){this.raw.hasImages=!0;break}}Et.prototype.decompressFrame=function(r,e){if(r>=this.raw.frames.length)return null;var t=this.raw.frames[r];if(t.image){var i=t.image.descriptor.width*t.image.descriptor.height,s=o(t.image.data.minCodeSize,t.image.data.blocks,i);t.image.descriptor.lct.interlaced&&(s=a(s,t.image.descriptor.width));var n={pixels:s,dims:{top:t.image.descriptor.top,left:t.image.descriptor.left,width:t.image.descriptor.width,height:t.image.descriptor.height}};return t.image.descriptor.lct&&t.image.descriptor.lct.exists?n.colorTable=t.image.lct:n.colorTable=this.raw.gct,t.gce&&(n.delay=(t.gce.delay||10)*10,n.disposalType=t.gce.extras.disposal,t.gce.extras.transparentColorGiven&&(n.transparentIndex=t.gce.transparentColorIndex)),e&&(n.patch=f(n)),n}return null;function o(c,u,l){var h=4096,d=-1,p=l,g,x,m,v,w,y,b,S,E,R,A,U,T,F,_,V,X,J=new Array(l),L=new Array(h),B=new Array(h),ie=new Array(h+1);for(T=c,x=1<<T,y=x+1,g=x+2,S=d,v=T+1,m=(1<<v)-1,R=0;R<x;R++)L[R]=0,B[R]=R;for(U=E=w=F=_=X=V=0,A=0;A<p;){if(_===0){if(E<v){U+=u[V]<<E,E+=8,V++;continue}if(R=U&m,U>>=v,E-=v,R>g||R==y)break;if(R==x){v=T+1,m=(1<<v)-1,g=x+2,S=d;continue}if(S==d){ie[_++]=B[R],S=R,F=R;continue}for(b=R,R==g&&(ie[_++]=F,R=S);R>x;)ie[_++]=B[R],R=L[R];F=B[R]&255,ie[_++]=F,g<h&&(L[g]=S,B[g]=F,g++,(g&m)===0&&g<h&&(v++,m+=g)),S=b}_--,J[X++]=ie[_],A++}for(A=X;A<p;A++)J[A]=0;return J}function a(c,u){for(var l=new Array(c.length),h=c.length/u,d=function(w,y){var b=c.slice(y*u,(y+1)*u);l.splice.apply(l,[w*u,u].concat(b))},p=[0,4,2,1],g=[8,8,4,2],x=0,m=0;m<4;m++)for(var v=p[m];v<h;v+=g[m])d(v,x),x++;return l}function f(c){for(var u=c.pixels.length,l=new Uint8ClampedArray(u*4),h=0;h<u;h++){var d=h*4,p=c.pixels[h],g=c.colorTable[p];l[d]=g[0],l[d+1]=g[1],l[d+2]=g[2],l[d+3]=p!==c.transparentIndex?255:0}return l}};Et.prototype.decompressFrames=function(r,e,t){e===void 0&&(e=0),t===void 0?t=this.raw.frames.length:t=Math.min(t,this.raw.frames.length);for(var i=[],s=e;s<t;s++){var n=this.raw.frames[s];n.image&&i.push(this.decompressFrame(s,r))}return i};var Mr=Et;var Ir=Mr;var re=class r{frames=[];index=0;canvas;ctx;pixelRatio;startTime;playTime=0;static async create(e,t){let i=await fetch(e).then(a=>a.arrayBuffer()).then(a=>new Ir(a)),s=i.decompressFrames(!0,void 0,void 0),{width:n,height:o}=i.raw.lsd;return new r(s,n,o,t)}constructor(e,t,i,s){this.frames=e,this.canvas=document.createElement("canvas"),this.ctx=this.canvas.getContext("2d"),this.pixelRatio=s,this.canvas.width=t,this.canvas.height=i,this.startTime=Date.now()}getCanvas(){return this.canvas}update(){let t=Date.now()-this.startTime;for(;this.playTime<t;){let n=this.frames[this.index%this.frames.length];this.playTime+=n.delay,this.index++}let i=this.frames[this.index%this.frames.length],s=new ImageData(i.patch,i.dims.width,i.dims.height);this.ctx.clearRect(0,0,this.canvas.width,this.canvas.height),this.ctx.putImageData(s,i.dims.left,i.dims.top)}};var Xe=class{gl;canvas;maxTextureSize;floatLinearFilter=!1;floatBlend=!1;isContextLost=!1;#t=new Set;#e=new Set;#r=new Set;constructor(e,t=!1){let i=e.getContext("webgl2",{alpha:!0,premultipliedAlpha:!0,antialias:!1,depth:!1,stencil:!1,preserveDrawingBuffer:t});if(!i)throw new Error("[VFX-JS] WebGL2 is not available.");this.gl=i,this.canvas=e,this.#i(),this.maxTextureSize=i.getParameter(i.MAX_TEXTURE_SIZE),e.addEventListener("webglcontextlost",this.#s,!1),e.addEventListener("webglcontextrestored",this.#n,!1)}setSize(e,t,i){let s=Math.floor(e*i),n=Math.floor(t*i);(this.canvas.width!==s||this.canvas.height!==n)&&(this.canvas.width=s,this.canvas.height=n)}addResource(e){this.#t.add(e)}removeResource(e){this.#t.delete(e)}onContextLost(e){return this.#e.add(e),()=>this.#e.delete(e)}onContextRestored(e){return this.#r.add(e),()=>this.#r.delete(e)}#i(){let e=this.gl;e.getExtension("EXT_color_buffer_float"),e.getExtension("EXT_color_buffer_half_float"),this.floatBlend=!!e.getExtension("EXT_float_blend"),this.floatLinearFilter=!!e.getExtension("OES_texture_float_linear")}#s=e=>{e.preventDefault(),this.isContextLost=!0;for(let t of this.#e)t()};#n=()=>{this.isContextLost=!1,this.#i();for(let e of this.#t)e.restore();for(let e of this.#r)e()}};var We=class{gl;vao;#t;#e;constructor(e){this.#t=e,this.gl=e.gl,this.#r(),e.addResource(this)}#r(){let e=this.gl,t=e.createVertexArray(),i=e.createBuffer();if(!t||!i)throw new Error("[VFX-JS] Failed to create quad VAO");this.vao=t,this.#e=i;let s=new Float32Array([-1,-1,0,1,-1,0,-1,1,0,-1,1,0,1,-1,0,1,1,0]);e.bindVertexArray(t),e.bindBuffer(e.ARRAY_BUFFER,i),e.bufferData(e.ARRAY_BUFFER,s,e.STATIC_DRAW),e.enableVertexAttribArray(0),e.vertexAttribPointer(0,3,e.FLOAT,!1,0,0),e.bindVertexArray(null),e.bindBuffer(e.ARRAY_BUFFER,null)}restore(){this.#r()}draw(){let e=this.gl;e.bindVertexArray(this.vao),e.drawArrays(e.TRIANGLES,0,6)}dispose(){this.#t.removeResource(this),this.gl.deleteVertexArray(this.vao),this.gl.deleteBuffer(this.#e)}};function Tt(r){return{phase:"hidden",direction:1,enterProgress:0,leaveProgress:0,isIn:!1,wasAbove:!1,wasBelow:!1,lastTime:r}}function Lr(r,e,t,i,s){let n=i===0?t:e>=i,o=s===0?!t:e<s,a=n&&!r.wasAbove,f=o&&!r.wasBelow;if(r.wasAbove=n,r.wasBelow=o,n&&!o)return!0;if(o&&!n)return!1;if(n&&o){if(a)return!0;if(f)return!1}return r.isIn}function Br(r,e){r.lastTime=e}function Dr(r,e,t,i){let s=t-r.lastTime;if(r.lastTime=t,r.isIn=e,Rs(r,e))return r;let n=(s<0?s:r.direction*s)/i;if(r.phase==="entering"){let o=r.enterProgress+n;n>0&&o>=1?Ge(r,"shown"):n<0&&o<=0?Ge(r,"hidden"):r.enterProgress=Ur(o)}else if(r.phase==="leaving"){let o=r.leaveProgress+n;n>0&&o>=1?Ge(r,"hidden"):n<0&&o<=0?Ge(r,"shown"):r.leaveProgress=Ur(o)}return r}function Rs(r,e){switch(r.phase){case"hidden":return e?(r.phase="entering",r.direction=1,!0):!1;case"shown":return e?!1:(r.phase="leaving",r.direction=1,!0);case"entering":return r.direction=e?1:-1,!1;case"leaving":return r.direction=e?-1:1,!1}}function Ge(r,e){r.phase=e,r.direction=1,r.enterProgress=e==="shown"?1:0,r.leaveProgress=0}function Ur(r){return Math.min(Math.max(r,0),1)}function $e(r,e,t,i={}){return new z(r,e,t,{float:i.float??!1})}function Je(r,e){let t=e.renderingToBuffer??!1,i;t?i="none":e.premultipliedAlpha?i="premultiplied":i="normal";let s=e.glslVersion??vt(e.fragmentShader),n=e.vertexShader??(s==="100"?Ft:ge);return new ee(r,n,e.fragmentShader,e.uniforms,i,s)}var me=class{pass;#t;#e;#r;#i;#s;#n;constructor(e,t,i,s,n,o,a,f){if(this.#i=s??!1,this.#s=n??!1,this.#n=o,this.#e={},this.#t={src:{value:null},offset:{value:new D},resolution:{value:new D},viewport:{value:new O},time:{value:0},mouse:{value:new D},passIndex:{value:0}},i)for(let[c,u]of Object.entries(i))typeof u=="function"?(this.#e[c]=u,this.#t[c]={value:u()}):this.#t[c]={value:u};this.pass=Je(e,{fragmentShader:t,uniforms:this.#t,renderingToBuffer:a??!1,premultipliedAlpha:!0,glslVersion:f})}get uniforms(){return this.#t}setUniforms(e,t,i,s,n,o){this.#t.src.value=e,this.#t.resolution.value.set(i.w*t,i.h*t),this.#t.offset.value.set(i.x*t,i.y*t),this.#t.time.value=s,this.#t.mouse.value.set(n*t,o*t)}updateCustomUniforms(e){for(let[t,i]of Object.entries(this.#e))this.#t[t]&&(this.#t[t].value=i());if(e)for(let[t,i]of Object.entries(e))this.#t[t]&&(this.#t[t].value=i())}initializeBackbuffer(e,t,i,s){this.#i&&!this.#r&&(this.#n?this.#r=new N(e,this.#n[0],this.#n[1],1,this.#s):this.#r=new N(e,t,i,s,this.#s))}resizeBackbuffer(e,t){this.#r&&!this.#n&&this.#r.resize(e,t)}registerBufferUniform(e){this.#t[e]||(this.#t[e]={value:null})}get backbuffer(){return this.#r}get persistent(){return this.#i}get float(){return this.#s}get size(){return this.#n}dispose(){this.pass.dispose(),this.#r?.dispose()}};var qe=class{#t;#e=new Map;constructor(e){this.#t=e}get(e,t,i){let s=`${t}\0${e}\0${i??""}`,n=this.#e.get(s);return n||(n=new Z(this.#t,e,t,i),this.#e.set(s,n)),n}get size(){return this.#e.size}dispose(){for(let e of this.#e.values())e.dispose();this.#e.clear()}};var Ke=new Map,Vr=!1;function kr(r,e){return r==="hic"||e===!0?null:typeof e=="number"?e.toString():r==="video"?"0.0001":"0"}function zr(r,e){let t=r.getContext("2d");t&&(t.clearRect(0,0,r.width,r.height),t.drawImage(e,0,0,r.width,r.height))}var je=class{#t;#e;#r;#i;#s;#n;#a;#c=[];#f;#l=new Map;#u=null;#h=!1;#p=new WeakSet;#w={};#E={};#v=0;#x=void 0;#o=2;#d=[];#g=new Ne({showPlain:e=>{if(e.type==="hic"){let t=e.srcTexture.source;t instanceof OffscreenCanvas&&zr(e.element,t)}else e.element.style.setProperty("opacity",e.originalOpacity.toString())},hidePlain:(e,t)=>{if(e.type==="hic"){let i=e.element;i.getContext("2d")?.clearRect(0,0,i.width,i.height)}else e.element.style.opacity=t},isRegistered:e=>this.#d.includes(e)});#m=0;#S=1;#_=Date.now()/1e3;#P=!1;#y=he(0);#I=he(0);#B=[0,0];#b=0;#C=0;#R=0;#A=0;#D=new WeakMap;#U=new Set;#V;constructor(e,t){this.#t=e,this.#e=t,this.#r=new Xe(t,e.preserveDrawingBuffer),this.#i=this.#r.gl,this.#i.clearColor(0,0,0,0),this.#o=e.pixelRatio,this.#S=e.timeScale,this.#_=Date.now()/1e3,this.#s=new We(this.#r),this.#n=new qe(this.#r),this.#V=new P(this.#r),typeof window<"u"&&(window.addEventListener("resize",this.#k),window.addEventListener("pointermove",this.#z)),this.#k(),this.#a=new Ve(this.#r),this.#ee(e.postEffects),this.#r.onContextRestored(()=>{this.#i.clearColor(0,0,0,0)})}destroy(){this.stop(),typeof window<"u"&&(window.removeEventListener("resize",this.#k),window.removeEventListener("pointermove",this.#z)),this.#f?.dispose();for(let e of this.#l.values())e?.dispose();for(let e of this.#c)e.pass.dispose();this.#u&&(this.#u.dispose(),this.#u=null,this.#h=!1);for(let e of[...this.#U])e.capture.dispose();this.#V.dispose(),this.#a.dispose(),this.#n.dispose(),this.#s.dispose()}#F(){if(typeof window>"u")return;let e=this.#e.ownerDocument,t=e.compatMode==="BackCompat"?e.body:e.documentElement,i=t.clientWidth,s=t.clientHeight,n=window.scrollX,o=window.scrollY,a,f;if(this.#t.fixedCanvas)a=0,f=0;else if(this.#t.wrapper)a=i*this.#t.scrollPadding[0],f=s*this.#t.scrollPadding[1];else{let l=e.body.scrollWidth-(n+i),h=e.body.scrollHeight-(o+s);a=Rt(i*this.#t.scrollPadding[0],0,l),f=Rt(s*this.#t.scrollPadding[1],0,h)}let c=i+a*2,u=s+f*2;(c!==this.#B[0]||u!==this.#B[1])&&(this.#e.style.width=`${c}px`,this.#e.style.height=`${u}px`,this.#r.setSize(c,u,this.#o),this.#y=he({top:-f,left:-a,right:i+a,bottom:s+f}),this.#I=he({top:0,left:0,right:i,bottom:s}),this.#B=[c,u],this.#b=a,this.#C=f),this.#t.fixedCanvas||this.#e.style.setProperty("transform",`translate(${n-a}px, ${o-f}px)`)}#k=async()=>{if(typeof window<"u"){for(let e of this.#U)e.resize();for(let e of this.#d)if(e.type==="text"&&e.isInViewport){let t=e.element.getBoundingClientRect(),i=Math.ceil(t.width),s=Math.ceil(t.height);(i!==e.width||s!==e.height)&&(await this.#H(e),e.width=i,e.height=s)}for(let e of this.#d)if(e.type==="text"&&!e.isInViewport){let t=e.element.getBoundingClientRect(),i=Math.ceil(t.width),s=Math.ceil(t.height);(i!==e.width||s!==e.height)&&(await this.#H(e),e.width=i,e.height=s)}}};#z=e=>{typeof window<"u"&&(this.#R=e.clientX,this.#A=window.innerHeight-e.clientY)};async#H(e){if(!this.#D.get(e.element)){this.#D.set(e.element,!0);try{let t=e.srcTexture,i=t.source instanceof OffscreenCanvas?t.source:void 0,s=await q(e.element,e.originalOpacity,i,this.maxTextureSize);if(s.width===0||s.height===0)return;let n=new P(this.#r,s);n.wrapS=t.wrapS,n.wrapT=t.wrapT,n.premultiplyAlpha=t.premultiplyAlpha,n.needsUpdate=!0,!e.chain&&e.passes.length>0&&(e.passes[0].uniforms.src.value=n),e.srcTexture=n,t.dispose()}catch(t){console.error(t)}finally{this.#D.set(e.element,!1)}}}async addElement(e,t={},i){if(t.effect!==void 0)return this.#T(e,t,t.effect,i);let s=this.#L(t),n=e.getBoundingClientRect(),o=Gr(e)?ze(n):ke(n),[a,f]=Nr(t.overflow),c=Oe(o,f),u=Hr(t.intersection),l=e.style.opacity===""?1:Number.parseFloat(e.style.opacity),h,d,p=!1;if(e instanceof HTMLImageElement){d="img";let T=H(e);if(p=!!T.match(/\.gif/i),p){let F=await re.create(T,this.#o);Ke.set(e,F),h=new P(this.#r,F.getCanvas())}else{let F=await Ee(T);h=new P(this.#r,F)}}else if(e instanceof HTMLVideoElement)h=new P(this.#r,e),d="video";else if(e instanceof HTMLCanvasElement)Y(e)&&i?(h=new P(this.#r,i),d="hic"):(h=new P(this.#r,e),d="canvas");else{let T=await q(e,l,void 0,this.maxTextureSize);h=new P(this.#r,T),d="text"}let[g,x]=Xr(t.wrap);h.wrapS=g,h.wrapT=x,h.needsUpdate=!0;let m=t.autoCrop??!0,v=kr(d,t.overlay),w={src:{value:h},resolution:{value:new D},offset:{value:new D},time:{value:0},enterTime:{value:-1},leaveTime:{value:-1},enterProgress:{value:0},leaveProgress:{value:0},mouse:{value:new D},intersection:{value:0},viewport:{value:new O},autoCrop:{value:m}},y={};if(t.uniforms!==void 0)for(let[T,F]of Object.entries(t.uniforms))typeof F=="function"?(w[T]={value:F()},y[T]=F):w[T]={value:F};let b;t.backbuffer&&(b=(()=>{let T=(c.right-c.left)*this.#o,F=(c.bottom-c.top)*this.#o;return new N(this.#r,T,F,this.#o,!1)})(),w.backbuffer={value:b.texture});let S=new Map,E=new Map;for(let T=0;T<s.length-1;T++){let F=s[T].target??`pass${T}`;s[T]={...s[T],target:F};let _=s[T].size,V=_?_[0]:(c.right-c.left)*this.#o,X=_?_[1]:(c.bottom-c.top)*this.#o;if(s[T].persistent){let J=_?1:this.#o,L=_?_[0]:c.right-c.left,B=_?_[1]:c.bottom-c.top;E.set(F,new N(this.#r,L,B,J,s[T].float))}else S.set(F,$e(this.#r,V,X,{float:s[T].float}))}let R=[];for(let T=0;T<s.length;T++){let F=s[T],_=F.frag,V={...w},X={};for(let[L,B]of S)L!==F.target&&_.match(new RegExp(`uniform\\s+sampler2D\\s+${L}\\b`))&&(V[L]={value:B.texture});for(let[L,B]of E)_.match(new RegExp(`uniform\\s+sampler2D\\s+${L}\\b`))&&(V[L]={value:B.texture});if(F.uniforms)for(let[L,B]of Object.entries(F.uniforms))typeof B=="function"?(V[L]={value:B()},X[L]=B):V[L]={value:B};let J=Je(this.#r,{vertexShader:F.vert,fragmentShader:_,uniforms:V,renderingToBuffer:F.target!==void 0,glslVersion:F.glslVersion});R.push({pass:J,uniforms:V,uniformGenerators:{...y,...X},target:F.target,persistent:F.persistent,float:F.float,size:F.size,backbuffer:F.target?E.get(F.target):void 0})}let A=this.#m,U={type:d,element:e,isInViewport:!1,intersectionState:Tt(A),width:o.right-o.left,height:o.bottom-o.top,passes:R,bufferTargets:S,startTime:A,enterTime:A,leaveTime:Number.NEGATIVE_INFINITY,release:t.release??Number.POSITIVE_INFINITY,isGif:p,isFullScreen:a,overflow:f,intersection:u,originalOpacity:l,srcTexture:h,zIndex:t.zIndex??0,backbuffer:b,autoCrop:m};this.#$(U,o,A),this.#W(U,v)}#W(e,t){!this.#g.adopt(e,t)&&t!==null&&e.element.style.setProperty("opacity",t),this.#d.push(e),this.#d.sort((i,s)=>i.zIndex-s.zIndex)}async#T(e,t,i,s){t.shader!==void 0&&console.warn("[VFX-JS] Both `shader` and `effect` specified; `effect` takes precedence."),t.overflow!==void 0&&console.warn("[VFX-JS] `overflow` is shader-path only and is ignored by the effect path. Use each effect's own `outputRect` (with `dims.canvasRect` for fullscreen) to control its dst rect.");let n=Array.isArray(i)?[...i]:[i];this.#Y(n);let o=e.getBoundingClientRect(),a=Gr(e)?ze(o):ke(o),[f,c]=Nr(t.overflow),u=Hr(t.intersection),l=e.style.opacity===""?1:Number.parseFloat(e.style.opacity),h,d,p=!1;if(e instanceof HTMLImageElement){d="img";let U=H(e);if(p=!!U.match(/\.gif/i),p){let T=await re.create(U,this.#o);Ke.set(e,T),h=new P(this.#r,T.getCanvas())}else{let T=await Ee(U);h=new P(this.#r,T)}}else if(e instanceof HTMLVideoElement)h=new P(this.#r,e),d="video";else if(e instanceof HTMLCanvasElement)Y(e)&&s?(h=new P(this.#r,s),d="hic"):(h=new P(this.#r,e),d="canvas");else{let U=await q(e,l,void 0,this.maxTextureSize);h=new P(this.#r,U),d="text"}let[g,x]=Xr(t.wrap);h.wrapS=g,h.wrapT=x,h.premultiplyAlpha=!0,h.needsUpdate=!0;let m=t.autoCrop??!0,v=kr(d,t.overlay),w=this.#m,y={type:d,element:e,isInViewport:!1,intersectionState:Tt(w),width:a.right-a.left,height:a.bottom-a.top,passes:[],bufferTargets:new Map,startTime:w,enterTime:w,leaveTime:Number.NEGATIVE_INFINITY,release:t.release??Number.POSITIVE_INFINITY,isGif:p,isFullScreen:f,overflow:c,intersection:u,originalOpacity:l,srcTexture:h,zIndex:t.zIndex??0,backbuffer:void 0,autoCrop:m,effectLastRenderTime:w},b=k(()=>y.srcTexture,()=>Ye(y.srcTexture,"w"),()=>Ye(y.srcTexture,"h")),S={},E={};if(t.uniforms)for(let[U,T]of Object.entries(t.uniforms))typeof T=="function"?(E[U]=T,S[U]=T()):S[U]=T;y.effectUniformGenerators=E,y.effectStaticUniforms=S;let R={autoCrop:m,glslVersion:t.glslVersion??"300 es"},A=new de(this.#r,this.#s,this.#o,n,R,b,!1,this.#n);try{await A.initAll()}catch(U){throw this.#G(n),h.dispose(),e.style.setProperty("opacity",l.toString()),U}y.chain=A,this.#$(y,a,w),this.#W(y,v)}#L(e){let t=s=>s.glslVersion===void 0&&e.glslVersion!==void 0?{...s,glslVersion:e.glslVersion}:s;if(Array.isArray(e.shader))return e.shader.map(t);let i=this.#j(e.shader||"uvGradient");return[t({frag:i})]}async updateElementEffects(e,t){let i=this.#d.find(c=>c.element===e);if(!i)throw new Error("[VFX-JS] updateElementEffects: element not registered");if(!i.chain)throw new Error("[VFX-JS] updateElementEffects: element is on the shader path; effect-only updates are not supported");let s=Array.isArray(t)?[...t]:[t],n=i.chain.effects,o=new Set(n),a=[];for(let c of s)if(!o.has(c)){if(this.#p.has(c))throw new Error("[VFX-JS] Effect instance already attached. Construct a new instance per `vfx.add()` / `postEffect`.");a.push(c)}await i.chain.replaceEffects(s);let f=new Set(s);for(let c of n)f.has(c)||this.#p.delete(c);for(let c of a)this.#p.add(c)}removeElement(e){let t=this.#d.findIndex(i=>i.element===e);if(t!==-1){let i=this.#d.splice(t,1)[0];if(i.chain)this.#G(i.chain.effects),i.chain.dispose();else{for(let s of i.bufferTargets.values())s.dispose();for(let s of i.passes)s.pass.dispose(),s.backbuffer?.dispose();i.backbuffer?.dispose()}i.srcTexture.dispose(),e.style.setProperty("opacity",i.originalOpacity.toString())}}updateTextElement(e){let t=this.#d.findIndex(i=>i.element===e);return t!==-1?this.#H(this.#d[t]):Promise.resolve()}async updateImageElement(e){let t=this.#d.find(o=>o.element===e);if(t?.type!=="img"||t.isGif)return;let i=await Ee(H(e)),s=t.srcTexture,n=new P(this.#r,i);n.wrapS=s.wrapS,n.wrapT=s.wrapT,n.premultiplyAlpha=s.premultiplyAlpha,n.needsUpdate=!0,!t.chain&&t.passes.length>0&&(t.passes[0].uniforms.src.value=n),t.srcTexture=n,s.dispose()}updateCanvasElement(e){let t=this.#d.find(i=>i.element===e);if(t){let i=t.srcTexture,s=new P(this.#r,e);s.wrapS=i.wrapS,s.wrapT=i.wrapT,s.premultiplyAlpha=i.premultiplyAlpha,s.needsUpdate=!0,!t.chain&&t.passes.length>0&&(t.passes[0].uniforms.src.value=s),t.srcTexture=s,i.dispose()}}updateHICTexture(e,t){let i=this.#d.find(o=>o.element===e);if(i?.type!=="hic")return;i.frozen&&zr(e,t);let s=i.srcTexture,n=this.#O(s,t);n!==s&&(!i.chain&&i.passes.length>0&&(i.passes[0].uniforms.src.value=n),i.srcTexture=n)}#O(e,t){if(e.source===t)return e.needsUpdate=!0,e;let i=new P(this.#r,t);return i.wrapS=e.wrapS,i.wrapT=e.wrapT,i.premultiplyAlpha=e.premultiplyAlpha,i.needsUpdate=!0,e.dispose(),i}async addCapture(e,t,i,s,n){let o=await fr({createTexture:a=>this.#X(a),uploadTexture:a=>this.#N(a),refreshTexture:(a,f)=>this.#O(a,f),textureSize:Ye,emptyTexture:this.#V,maxTextureSize:this.maxTextureSize,stillZIndex:i},e,t,()=>{this.#U.delete(o),s?.()},n);return this.#U.add(o),o.capture}#N(e){try{e.upload(0)}catch(t){throw new Error(`[VFX-JS] capture() could not upload the source: ${t}`)}}#X(e){let t=new P(this.#r,e);return t.premultiplyAlpha=!0,t}hasElement(e){return this.#d.some(t=>t.element===e)}emptyTexture(){return k(()=>this.#V,()=>0,()=>0)}liveTexture(){return lr(e=>this.#X(e),(e,t)=>this.#O(e,t),Ye)}freezeInside(e){return this.#g.freezeInside(e,this.#d)}isFrozen(e){return this.#d.some(t=>t.element===e&&t.frozen)}forceRender(e){let t=this.#d.find(i=>i.element===e);return!t||t.forceRender?()=>{}:(t.forceRender=!0,()=>{t.forceRender=!1})}get maxTextureSize(){return this.#r.maxTextureSize}isPlaying(){return this.#x!==void 0}play(){this.isPlaying()||(this.#_=Date.now()/1e3,this.#x=requestAnimationFrame(this.#q))}get time(){return this.#m}setTime(e){this.#m=e,this.#P=!0}get timeScale(){return this.#S}set timeScale(e){this.#S=e}stop(){this.#x!==void 0&&(cancelAnimationFrame(this.#x),this.#x=void 0)}render(){let e=Date.now()/1e3;this.#P?this.#P=!1:this.#m+=(e-this.#_)*this.#S,this.#_=e;let t=this.#m,i=this.#i;this.#F(),i.bindFramebuffer(i.FRAMEBUFFER,null),i.viewport(0,0,this.#e.width,this.#e.height),i.clear(i.COLOR_BUFFER_BIT);let s=this.#y.right-this.#y.left,n=this.#y.bottom-this.#y.top,o=W(0,0,s,n),a=this.#K();a&&(this.#se(s,n),this.#f&&(i.bindFramebuffer(i.FRAMEBUFFER,this.#f.fbo),i.clear(i.COLOR_BUFFER_BIT),i.bindFramebuffer(i.FRAMEBUFFER,null)));for(let f of this.#U)f.tick();for(let f of this.#d){if(f.frozen){Br(f.intersectionState,t);continue}let c=f.element.getBoundingClientRect(),u=f.type==="text"?ze(c):ke(c),l=this.#$(f,u,t);if(!l.isVisible)continue;if(f.chain){this.#Q(f,u,l,t);continue}let h=f.passes[0].uniforms;h.time.value=t-f.startTime,h.resolution.value.set((u.right-u.left)*this.#o,(u.bottom-u.top)*this.#o),h.mouse.value.set((this.#R+this.#b)*this.#o,(this.#A+this.#C)*this.#o);for(let v of f.passes)for(let[w,y]of Object.entries(v.uniformGenerators))v.uniforms[w].value=y();Ke.get(f.element)?.update(),(f.type==="video"||f.isGif)&&(h.src.value.needsUpdate=!0);let d=Te(u,n,this.#b,this.#C),p=Te(l.rectWithOverflow,n,this.#b,this.#C);f.backbuffer&&(f.passes[0].uniforms.backbuffer.value=f.backbuffer.texture);{let v=f.isFullScreen?o:p,w=Math.max(1,v.w*this.#o),y=Math.max(1,v.h*this.#o),b=Math.max(1,v.w),S=Math.max(1,v.h);for(let E=0;E<f.passes.length-1;E++){let R=f.passes[E];if(!R.size)if(R.backbuffer)R.backbuffer.resize(b,S);else{let A=f.bufferTargets.get(R.target);A&&(A.width!==w||A.height!==y)&&A.setSize(w,y)}}}let g=new Map;for(let v of f.passes)v.backbuffer&&v.target&&g.set(v.target,v.backbuffer.texture);let x=f.srcTexture;for(let v=0;v<f.passes.length-1;v++){let w=f.passes[v],y=f.isFullScreen?o:p;w.uniforms.src.value=x;for(let[E,R]of g)w.uniforms[E]&&(w.uniforms[E].value=R);for(let[E,R]of Object.entries(w.uniformGenerators))w.uniforms[E]&&(w.uniforms[E].value=R());let b=w.size?W(0,0,w.size[0],w.size[1]):W(0,0,y.w,y.h),S=Fs(c,d,y,w.size,[this.#R,this.#A],[this.#b,this.#C],this.#o);if(w.uniforms.resolution.value.set(...S.resolution),w.uniforms.offset.value.set(...S.offset),w.uniforms.mouse.value.set(...S.mouse),w.backbuffer)this.#M(w.pass,w.backbuffer.target,b,w.uniforms,!0),w.backbuffer.swap(),x=w.backbuffer.texture;else{let E=f.bufferTargets.get(w.target);if(!E)continue;this.#M(w.pass,E,b,w.uniforms,!0),x=E.texture}w.target&&g.set(w.target,x)}let m=f.passes[f.passes.length-1];m.uniforms.src.value=x,m.uniforms.resolution.value.set(c.width*this.#o,c.height*this.#o),m.uniforms.offset.value.set(d.x*this.#o,d.y*this.#o),m.uniforms.mouse.value.set((this.#R+this.#b)*this.#o,(this.#A+this.#C)*this.#o);for(let[v,w]of g)m.uniforms[v]&&(m.uniforms[v].value=w);for(let[v,w]of Object.entries(m.uniformGenerators))m.uniforms[v]&&(m.uniforms[v].value=w());f.backbuffer?(m.uniforms.backbuffer.value=f.backbuffer.texture,f.isFullScreen?(f.backbuffer.resize(s,n),this.#J(f,d.x,d.y),this.#M(m.pass,f.backbuffer.target,o,m.uniforms,!0),f.backbuffer.swap(),this.#a.setUniforms(f.backbuffer.texture,this.#o,o),this.#M(this.#a.pass,a&&this.#f||null,o,this.#a.uniforms,!1)):(f.backbuffer.resize(p.w,p.h),this.#J(f,f.overflow.left,f.overflow.bottom),this.#M(m.pass,f.backbuffer.target,f.backbuffer.getViewport(),m.uniforms,!0),f.backbuffer.swap(),this.#a.setUniforms(f.backbuffer.texture,this.#o,p),this.#M(this.#a.pass,a&&this.#f||null,p,this.#a.uniforms,!1))):(this.#J(f,d.x,d.y),this.#M(m.pass,a&&this.#f||null,f.isFullScreen?o:p,m.uniforms,!1))}a&&this.#f&&(this.#u&&this.#h?this.#re(o,t):this.#ie(o,t))}#q=()=>{this.isPlaying()&&(this.render(),this.#x=requestAnimationFrame(this.#q))};#Q(e,t,i,s){let n=e.chain;if(!n)return;let o=this.#o;Ke.get(e.element)?.update(),(e.type==="video"||e.isGif)&&(e.srcTexture.needsUpdate=!0);let a={...e.effectStaticUniforms??{}};if(e.effectUniformGenerators)for(let[w,y]of Object.entries(e.effectUniformGenerators))a[w]=y();let f=this.#y.right-this.#y.left,c=this.#y.bottom-this.#y.top,u=Te(t,c,this.#b,this.#C),l=this.#R+this.#b-u.x,h=this.#A+this.#C-u.y,d=t.right-t.left,p=t.bottom-t.top,g=e.effectLastRenderTime??s,x=s-g;e.effectLastRenderTime=s;let v=this.#K()&&this.#f?_e(this.#f):null;n.run({time:s-e.startTime,deltaTime:x,mouse:[l*o,h*o],mouseViewport:[this.#R*o,this.#A*o],intersection:i.intersection,enterTime:Qe(s-e.enterTime),leaveTime:Qe(s-e.leaveTime),enterProgress:i.enterProgress,leaveProgress:i.leaveProgress,resolvedUniforms:a,canvasSize:[f,c],canvasBufferSize:[f*o,c*o],elementSize:[d,p],elementBufferSize:[d*o,p*o],elementRectOnCanvasPx:{x:u.x*o,y:u.y*o,w:u.w*o,h:u.h*o},finalTarget:v,isVisible:i.isVisible})}#K(){return this.#c.length>0||this.#u!==null&&this.#h}#Y(e){for(let t of e)if(this.#p.has(t))throw new Error("[VFX-JS] Effect instance already attached. Construct a new instance per `vfx.add()` / `postEffect`.");for(let t of e)this.#p.add(t)}#G(e){for(let t of e)this.#p.delete(t)}#Z(e){let t=e.hitTestPadBuffer,i=this.#o;return K({top:t.top/i,right:t.right/i,bottom:t.bottom/i,left:t.left/i})}#$(e,t,i){let s=e.chain?this.#Z(e.chain):e.overflow,n=Oe(t,s),o=e.isFullScreen||Or(this.#I,n),a=Oe(this.#I,e.intersection.rootMargin),f=Fr(a,t);Ps(e,f,Or(a,t),i);let{enterProgress:c,leaveProgress:u}=e.intersectionState;e.isInViewport=o;let l=o&&i-e.leaveTime<=e.release||e.forceRender===!0&&t.right>t.left&&t.bottom>t.top;return l&&!e.chain&&e.passes.length>0&&Cs(e.passes[0].uniforms,e,f,i),{isVisible:l,intersection:f,rectWithOverflow:n,enterProgress:c,leaveProgress:u}}#j(e){return e in tt?tt[e]:e}#M(e,t,i,s,n){let o=this.#i;n&&t!==null&&t!==this.#f&&(o.bindFramebuffer(o.FRAMEBUFFER,t.fbo),o.viewport(0,0,t.width,t.height),o.clear(o.COLOR_BUFFER_BIT));let a=s.viewport;a&&a.value instanceof O&&a.value.set(i.x*this.#o,i.y*this.#o,i.w*this.#o,i.h*this.#o);try{Zt(o,this.#s,e,t,i,this.#B[0],this.#B[1],this.#o)}catch(f){console.error(f)}}#J(e,t,i){let s=e.passes[0].uniforms.offset.value;s.x=t*this.#o,s.y=i*this.#o}#ee(e){let t=e.length===1&&!("frag"in e[0])?e[0]:null;if(t&&t.effect!==void 0){this.#te(t,t.effect);return}let i=[],s=[];for(let o of e)"frag"in o&&s.push(o);for(let o=0;o<s.length-1;o++)s[o].target||(s[o]={...s[o],target:`pass${o}`});for(let o of e){let a,f,c;if("frag"in o)a=o.frag,f=new me(this.#r,a,o.uniforms,o.persistent??!1,o.float??!1,o.size,o.target!==void 0,o.glslVersion),c=o.target;else{if(o.shader===void 0)throw new Error("VFXPostEffect requires `shader` (the `effect` path is not implemented yet).");a=this.#j(o.shader),f=new me(this.#r,a,o.uniforms,o.persistent??!1,o.float??!1,void 0,!1,o.glslVersion),o.persistent&&f.registerBufferUniform("backbuffer"),c=void 0}i.push(a);let u={};if(o.uniforms)for(let[l,h]of Object.entries(o.uniforms))typeof h=="function"&&(u[l]=h);this.#c.push({pass:f,target:c,generators:u})}for(let o of s)o.target&&this.#l.set(o.target,void 0);let n=this.#c.map(o=>o.target).filter(o=>o!==void 0);for(let o=0;o<this.#c.length;o++)for(let a of n)i[o].match(new RegExp(`uniform\\s+sampler2D\\s+${a}\\b`))&&this.#c[o].pass.registerBufferUniform(a)}#te(e,t){e.shader!==void 0&&console.warn("[VFX-JS] Both `shader` and `effect` specified on post-effect; `effect` takes precedence.");let i=Array.isArray(t)?[...t]:[t];this.#Y(i);let s=k(()=>{let a=this.#f;if(!a)throw new Error("[VFX-JS] post-effect chain active without target");return a.texture},()=>this.#f?.width??0,()=>this.#f?.height??0),n={autoCrop:!0,glslVersion:e.glslVersion??"300 es"},o=new de(this.#r,this.#s,this.#o,i,n,s,!0,this.#n);if(e.uniforms)for(let[a,f]of Object.entries(e.uniforms))typeof f=="function"?(this.#E[a]=f,this.#w[a]=f()):this.#w[a]=f;this.#u=o,this.#v=this.#m,o.initAll().then(()=>{this.#u===o&&(this.#h=!0)}).catch(a=>{console.error("[VFX-JS] Post-effect init failed; post-effect disabled:",a),this.#u===o&&(this.#G(this.#u.effects),this.#u.dispose(),this.#u=null,this.#h=!1)})}#re(e,t){let i=this.#u;if(!i)return;let s=this.#o,n={...this.#w};for(let[d,p]of Object.entries(this.#E))n[d]=p();let o=this.#y.right-this.#y.left,a=this.#y.bottom-this.#y.top,f=this.#v,c=t-f;this.#v=t;let u=[o,a],l=[o*s,a*s],h={x:e.x*s,y:e.y*s,w:e.w*s,h:e.h*s};i.run({time:t,deltaTime:c,mouse:[this.#R*s,this.#A*s],mouseViewport:[this.#R*s,this.#A*s],intersection:1,enterTime:0,leaveTime:0,enterProgress:1,leaveProgress:0,resolvedUniforms:n,canvasSize:u,canvasBufferSize:l,elementSize:u,elementBufferSize:l,elementRectOnCanvasPx:h,finalTarget:null,isVisible:!0})}#ie(e,t){if(!this.#f)return;let i=this.#f.texture,s=new Map;for(let{pass:n,target:o}of this.#c)o&&n.backbuffer&&s.set(o,n.backbuffer.texture);for(let n=0;n<this.#c.length;n++){let{pass:o,target:a,generators:f}=this.#c[n],c=n===this.#c.length-1,u=this.#R+this.#b,l=this.#A+this.#C,h=o.size;if(h){let[d,p]=h;o.uniforms.src.value=i,o.uniforms.resolution.value.set(d,p),o.uniforms.offset.value.set(0,0),o.uniforms.time.value=t,o.uniforms.mouse.value.set(u/e.w*d,l/e.h*p)}else o.setUniforms(i,this.#o,e,t,u,l);o.uniforms.passIndex.value=n,o.updateCustomUniforms(f);for(let[d,p]of s){let g=o.uniforms[d];g&&(g.value=p)}if(c)o.backbuffer?(o.uniforms.backbuffer&&(o.uniforms.backbuffer.value=o.backbuffer.texture),this.#M(o.pass,o.backbuffer.target,e,o.uniforms,!0),o.backbuffer.swap(),this.#a.setUniforms(o.backbuffer.texture,this.#o,e),this.#M(this.#a.pass,null,e,this.#a.uniforms,!1)):this.#M(o.pass,null,e,o.uniforms,!1);else if(o.backbuffer){o.uniforms.backbuffer&&(o.uniforms.backbuffer.value=o.backbuffer.texture);let d=h?W(0,0,h[0]/this.#o,h[1]/this.#o):e;this.#M(o.pass,o.backbuffer.target,d,o.uniforms,!0),o.backbuffer.swap(),i=o.backbuffer.texture,a&&s.set(a,o.backbuffer.texture)}else{let d=a??`postEffect${n}`,p=this.#l.get(d),g=h?h[0]:e.w*this.#o,x=h?h[1]:e.h*this.#o;(!p||p.width!==g||p.height!==x)&&(p?.dispose(),p=$e(this.#r,g,x,{float:o.float}),this.#l.set(d,p));let m=h?W(0,0,h[0]/this.#o,h[1]/this.#o):e;this.#M(o.pass,p,m,o.uniforms,!0),i=p.texture,a&&s.set(a,p.texture)}}}#se(e,t){let i=e*this.#o,s=t*this.#o;(!this.#f||this.#f.width!==i||this.#f.height!==s)&&(this.#f?.dispose(),this.#f=$e(this.#r,i,s));for(let{pass:n}of this.#c)n.persistent&&!n.backbuffer?n.initializeBackbuffer(this.#r,e,t,this.#o):n.backbuffer&&n.resizeBackbuffer(e,t)}};function Or(r,e){return e.left<=r.right&&e.right>=r.left&&e.top<=r.bottom&&e.bottom>=r.top}function Nr(r){return r===!0?[!0,bt]:r===void 0?[!1,bt]:[!1,K(r)]}function Fs(r,e,t,i,s,n,o){let a=s[0]+n[0]-t.x,f=s[1]+n[1]-t.y;return i?{resolution:[i[0],i[1]],offset:[0,0],mouse:[a/t.w*i[0],f/t.h*i[1]]}:{resolution:[r.width*o,r.height*o],offset:[(e.x-t.x)*o,(e.y-t.y)*o],mouse:[a*o,f*o]}}function Ps(r,e,t,i){let s=r.intersectionState,n=s.isIn,o=r.isFullScreen||Lr(s,e,t,r.intersection.threshold,r.intersection.leaveThreshold);!n&&o&&(r.enterTime=i,r.leaveTime=Number.POSITIVE_INFINITY),n&&!o&&(r.leaveTime=i),Dr(s,o,i,r.intersection.duration)}function Cs(r,e,t,i){r.intersection.value=t,r.enterTime.value=Qe(i-e.enterTime),r.leaveTime.value=Qe(i-e.leaveTime),r.enterProgress.value=e.intersectionState.enterProgress,r.leaveProgress.value=e.intersectionState.leaveProgress}function Hr(r){let e=r?.threshold??0,t=K(r?.rootMargin??0),i=r?.leaveThreshold??e,s=r?.duration??1;return Number.isFinite(s)&&s>0||(Vr||(Vr=!0,console.warn(`[VFX-JS] \`intersection.duration\` must be a finite number above 0, got ${s}. Using 1 instead.`)),s=1),{threshold:e,leaveThreshold:i,rootMargin:t,duration:s}}function Ye(r,e){let t=r.source;if(!t)return 0;if(typeof HTMLImageElement<"u"&&t instanceof HTMLImageElement)return e==="w"?t.naturalWidth:t.naturalHeight;if(typeof HTMLVideoElement<"u"&&t instanceof HTMLVideoElement)return e==="w"?t.videoWidth:t.videoHeight;let i=t;return e==="w"?i.width:i.height}function St(r){return r==="repeat"?"repeat":r==="mirror"?"mirror":"clamp"}function Xr(r){if(!r)return["clamp","clamp"];if(Array.isArray(r))return[St(r[0]),St(r[1])];let e=St(r);return[e,e]}function Rt(r,e,t){return Math.max(e,Math.min(t,r))}var Wr=1e6;function Qe(r){return Rt(r,-Wr,Wr)}function Gr(r){return!(r instanceof HTMLImageElement||r instanceof HTMLVideoElement||r instanceof HTMLCanvasElement)}function $r(){try{let r=document.createElement("canvas");return(r.getContext("webgl2")||r.getContext("webgl"))!==null}catch{return!1}}var $;function As(){if(typeof window>"u")throw"Cannot find 'window'. VFX-JS only runs on the browser.";if(typeof document>"u")throw"Cannot find 'document'. VFX-JS only runs on the browser."}function _s(r){return{position:r?"fixed":"absolute",top:0,left:0,width:"0px",height:"0px","z-index":9999,"pointer-events":"none"}}function Ms(r){return r instanceof HTMLImageElement||r instanceof HTMLVideoElement||r instanceof HTMLCanvasElement}function Jr(r,e){return e||!Ms(r)}var Ze=class{static#t=new Set;#e;#r;#i=new Map;#s=new Set;#n=new Set;#a=new Set;#c=new Map;#f;#l=!1;static init(e){try{return new $(e)}catch{return null}}constructor(e={}){if(As(),!$r())throw new Error("[VFX-JS] WebGL is not available in this environment.");let t=br(e);this.#f=hr();let i=document.createElement("canvas"),s=_s(t.fixedCanvas);for(let[n,o]of Object.entries(s))i.style.setProperty(n,o.toString());t.zIndex!==void 0&&i.style.setProperty("z-index",t.zIndex.toString()),(t.wrapper??document.body).appendChild(i),this.#r=i,this.#e=new je(t,i),$.#t.add(this),t.autoplay&&this.play()}async add(e,t,i){if(!this.#f){for(let s of $.#t){let n=s.#c.get(e);if(n&&Jr(e,n.hide))throw new Error("[VFX-JS] This element is captured. Dispose the capture before add.")}this.#n.add(e);try{e instanceof HTMLImageElement?await this.#E(e,t):e instanceof HTMLVideoElement?await this.#v(e,t):e instanceof HTMLCanvasElement?Y(e)&&i?await this.#w(e,t,i):await this.#x(e,t):await this.#o(e,t)}finally{this.#n.delete(e)}}}updateHICTexture(e,t){this.#e.updateHICTexture(e,t)}get reducedMotion(){return this.#f}get maxTextureSize(){return this.#e.maxTextureSize}get canvas(){return this.#r}addHTML(e,t){return this.#u(e,t,!1)}addHTMLWithStill(e,t){return this.#u(e,t,!0)}async#u(e,t,i){if(this.#f)return;for(let f of $.#t)if(f.#c.has(e))throw new Error("[VFX-JS] This element is captured. Dispose the capture before addHTML.");if(!Q())return console.warn("html-in-canvas not supported, falling back to dom-to-canvas"),this.add(e,t);t.overlay!==void 0&&console.warn("addHTML does not support overlay mode (layoutsubtree hides children). Ignoring overlay option.");let{overlay:s,...n}=t,o=this.#i.get(e);o&&this.#e.removeElement(o),this.#s.add(e);let a;try{let f=await be(e,{onCapture:c=>{this.#e.updateHICTexture(f.canvas,c)},maxSize:this.#e.maxTextureSize,stillCover:i?{zIndex:this.#p()}:void 0});o=f.canvas,a=f.initialCapture,this.#i.set(e,o)}finally{this.#s.delete(e)}await this.#w(o,n,a)}async capture(e,t={}){if(this.#f)return this.#h(e);if(this.#l)throw new Error("[VFX-JS] This VFX instance is destroyed.");if(e===document.documentElement||e===document.body||[...$.#t].some(o=>e.contains(o.#r)))throw new Error("[VFX-JS] capture() cannot take <html>, <body> or an element that contains a VFX canvas.");let i=t.hide??!1;for(let o of $.#t){if(o.#c.has(e))throw new Error(o===this?"[VFX-JS] This element is already captured. Share the capture instead.":"[VFX-JS] This element is already captured by another VFX instance.");if(o.#i.has(e)||o.#s.has(e))throw new Error("[VFX-JS] capture() cannot take an element that addHTML or a transition has wrapped.");if((o.#e.hasElement(e)||o.#n.has(e))&&Jr(e,i))throw new Error("[VFX-JS] capture() cannot take an element added with add(). Remove it first.")}let s={hide:i,abort:new AbortController};this.#c.set(e,s);let n;try{n=await this.#e.addCapture(e,t,this.#p(),()=>this.#c.delete(e),s.abort.signal)}catch(o){throw this.#c.delete(e),this.#l?new Error("[VFX-JS] This VFX instance was destroyed during capture()."):o}if(this.#l)throw n.dispose(),new Error("[VFX-JS] This VFX instance was destroyed during capture().");return n}#h(e){let t=xt(e);return{texture:this.#e.emptyTexture(),rect:t&&{x:t.left,y:t.top,width:t.width,height:t.height},update:()=>Promise.resolve(!1),dispose:()=>{}}}#p(){let e=Number.parseInt(this.#r.style.zIndex,10);return Number.isNaN(e)?9998:e-1}async#w(e,t,i){try{await this.#e.addElement(e,t,i)}finally{xe(e,this.#e.isFrozen(e))}}addTransition(e,t={}){let i=new De(this,e,t,()=>this.#a.delete(i));return this.#a.add(i),i}freezeInside(e){return this.#e.freezeInside(e)}captureLive(e){return Q()?ur(e,this.#e.liveTexture(),this.#e.maxTextureSize):{texture:null,dispose:()=>{}}}lockSize(e){let t=this.#i.get(e);return t?It(t):()=>{}}forceRender(e){let t=this.#i.get(e)??e;return this.#e.forceRender(t)}remove(e){let t=this.#i.get(e);t?(fe(t,e),this.#i.delete(e),this.#e.removeElement(t)):this.#e.removeElement(e)}updateEffects(e,t){if(this.#f)return Promise.resolve();let i=this.#i.get(e)??e;return this.#e.updateElementEffects(i,t)}async update(e){await this.updateInTime(e)}async updateInTime(e){let i=this.#i.get(e)??(e instanceof HTMLCanvasElement?e:null),s=i?we(i):void 0;return s||(e instanceof HTMLImageElement?await this.#e.updateImageElement(e):e instanceof HTMLCanvasElement?this.#e.updateCanvasElement(e):await this.#e.updateTextElement(e),!0)}play(){this.#f||this.#e.play()}stop(){this.#e.stop()}render(){this.#f||this.#e.render()}get time(){return this.#e.time}setTime(e){this.#e.setTime(e)}get timeScale(){return this.#e.timeScale}set timeScale(e){this.#e.timeScale=e}destroy(){this.#l=!0,$.#t.delete(this);for(let{abort:e}of this.#c.values())e.abort();for(let e of this.#a)e.destroy();this.#a.clear();for(let[e,t]of this.#i)fe(t,e);this.#i.clear(),this.#e.destroy(),this.#r.remove()}#E(e,t){return e.complete?this.#e.addElement(e,t):new Promise((i,s)=>{e.addEventListener("load",()=>{this.#e.addElement(e,t).then(i,s)},{once:!0})})}#v(e,t){return e.readyState>=3?this.#e.addElement(e,t):new Promise((i,s)=>{e.addEventListener("canplay",()=>{this.#e.addElement(e,t).then(i,s)},{once:!0})})}#x(e,t){return this.#e.addElement(e,t)}#o(e,t){return this.#e.addElement(e,t)}};$=Ze;export{Ze as VFX};
