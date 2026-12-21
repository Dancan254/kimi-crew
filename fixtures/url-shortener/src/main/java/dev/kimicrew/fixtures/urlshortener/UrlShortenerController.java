package dev.kimicrew.fixtures.urlshortener;

import java.net.URI;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class UrlShortenerController {
    private final UrlShortenerService shortener;

    public UrlShortenerController(UrlShortenerService shortener) {
        this.shortener = shortener;
    }

    @PostMapping(path = "/api/shorten", produces = MediaType.TEXT_PLAIN_VALUE)
    public ResponseEntity<String> shorten(@RequestParam URI target) {
        String code = shortener.shorten(target);
        return ResponseEntity.created(URI.create("/" + code))
                .contentType(MediaType.TEXT_PLAIN)
                .body(code);
    }

    @GetMapping("/{code}")
    public ResponseEntity<Void> resolve(@PathVariable String code) {
        return ResponseEntity.status(HttpStatus.FOUND)
                .location(shortener.resolve(code))
                .build();
    }
}
