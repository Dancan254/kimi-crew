package dev.kimicrew.fixtures.urlshortener;

import java.net.URI;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

@Service
public class UrlShortenerService {
    private final ConcurrentMap<String, URI> targets = new ConcurrentHashMap<>();
    private final ShortCodeGenerator codes;

    public UrlShortenerService(ShortCodeGenerator codes) {
        this.codes = codes;
    }

    public String shorten(URI target) {
        String code = codes.nextCode();
        URI existing = targets.putIfAbsent(code, target);
        if (existing != null) {
            throw new ResponseStatusException(HttpStatus.CONFLICT, "Duplicate short code: " + code);
        }
        return code;
    }

    public URI resolve(String code) {
        URI target = targets.get(code);
        if (target == null) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND, "Unknown short code");
        }
        return target;
    }
}
