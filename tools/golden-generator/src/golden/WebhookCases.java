package golden;

import java.lang.reflect.Constructor;
import java.lang.reflect.Method;
import java.net.InetAddress;
import java.net.URI;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Random;
import java.util.UUID;

import com.example.einvoice.webhook.WebhookDeliveryService;
import com.example.einvoice.webhook.WebhookRepository.Claim;
import com.example.einvoice.webhook.WebhookRepository.DocumentFacts;
import com.example.einvoice.webhook.WebhookSigner;
import com.example.einvoice.webhook.WebhookUrlException;
import com.example.einvoice.webhook.WebhookUrlPolicy;

import tools.jackson.databind.json.JsonMapper;

/**
 * Lo que los avisos deciden o escriben sin red ni base de datos: cómo {@code WebhookUrlPolicy} lee y comprueba
 * una dirección (con nombres de mentira, como {@code WebhookUrlPolicyTest}), qué direcciones IP son públicas, la
 * firma de {@code WebhookSigner} y el cuerpo de un aviso ({@code WebhookDeliveryService.body}, por reflexión). Es
 * determinista.
 */
final class WebhookCases {

	/** Nombres de mentira: lo que resuelve cada uno. Los demás nombres no existen; los literales se interpretan. */
	private static final Map<String, List<String>> NAMES = Map.of("hooks.example.com", List.of("93.184.216.34"),
			"interno.example.com", List.of("10.0.0.7"), "mixto.example.com", List.of("93.184.216.34", "127.0.0.1"),
			"seis.example.com", List.of("2606:4700::1111"), "mapeado.example.com", List.of("::ffff:10.0.0.1"));

	private WebhookCases() {
	}

	static Map<String, Object> generate() throws Exception {
		Map<String, Object> json = new LinkedHashMap<>();
		json.put("names", NAMES);
		json.put("urls", urls());
		json.put("addresses", addresses());
		json.put("signatures", signatures());
		json.put("bodies", bodies());
		return json;
	}

	private static InetAddress[] resolve(String host) throws UnknownHostException {
		List<String> known = NAMES.get(host);
		if (known == null) {
			if (host.matches("[0-9a-fA-FxX:.\\[\\]]+")) {
				return InetAddress.getAllByName(host);
			}
			throw new UnknownHostException(host);
		}
		InetAddress[] addresses = new InetAddress[known.size()];
		for (int i = 0; i < addresses.length; i++) {
			addresses[i] = InetAddress.getByName(known.get(i));
		}
		return addresses;
	}

	// ------------------------------------------------------------- direcciones de los avisos

	private static List<Object> urls() {
		List<String> values = new ArrayList<>(List.of("https://hooks.example.com/facturas?ficha=abc",
				"https://hooks.example.com:8443/x", "https://seis.example.com/x", "http://hooks.example.com/x",
				"ftp://hooks.example.com/x", "hooks.example.com/x", "https://usuario:clave@hooks.example.com/x",
				"https://usuario@hooks.example.com/x", "https://@hooks.example.com/x", "https://hooks.example.com/x#parte",
				"https://hooks.example.com/x#", "https:///solo-ruta", "https://hooks.example.com:0/x",
				"https://hooks.example.com:70000/x", "https://hooks.example.com:65535/x", "https://hooks.example.com:65536/x",
				"https://hooks.example.com:/x", "https://hooks.example.com:443/x", "https://hooks.example.com:080/x",
				"https://hooks.example.com:-1/x", "https://hooks.example.com:abc/x", "https://hooks.example.com/con espacio",
				"", " ", "https://hooks.example.com/facturación/avisos", "https://hooks.example.com/x?cliente=peña",
				"https://hooks.example.com./x", "https://hooks.example.com/facturaci%C3%B3n/avisos",
				"https://hooks.example.com/%zz", "https://hooks.example.com/%", "https://hooks.example.com/%4",
				"HTTPS://Hooks.Example.COM/x", "Https://hooks.example.com/x", "https://hooks.example.com", "https://hooks.example.com?x=1",
				"https://hooks.example.com/?", "https://hooks.example.com//doble", "https://hooks.example.com/a/../b",
				"https://hooks.example.com/x?a=b&c=d%20e", "https://hooks.example.com/x?a=[1]", "https://hooks.example.com/[x]",
				"https://hooks.example.com/x|y", "https://hooks.example.com/x\\y", "https://hooks.example.com/x^y",
				"https://hooks.example.com/x`y", "https://hooks.example.com/x{y}", "https://hooks.example.com/x\"y",
				"https://hooks.example.com/x<y>", "https://hooks.example.com/~usuario", "https://hooks.example.com/x;a=b",
				"https://hooks.example.com/x?a=b#", "https://hooks.example.com/x!$&'()*+,;=:@", "https://2130706433/x",
				"https://0x7f.0.0.1/x", "https://127.1/x", "https://127.0.0.1/x", "https://[::1]/x", "https://[::1]:8443/x",
				"https://[::ffff:10.0.0.1]/x", "https://[2606:4700:4700::1111]/aviso", "https://[2001:db8::1]/x",
				"https://[::1/x", "https://::1/x", "https://[fe80::1%25eth0]/x", "https://[v1.x]/x",
				"https://169.254.169.254/latest/meta-data", "https://interno.example.com/x", "https://mixto.example.com/x",
				"https://mapeado.example.com/x", "https://no-existe.example.com/x", "https://mi_servidor.example/x",
				"https://-guion.example/x", "https://guion-.example/x", "https://a..b.example/x", "https://.example.com/x",
				"https://xn--andu-hqa.example/x", "https://EJEMPLO.example/x", "https://1.example/x", "https://example.1/x",
				"https://example.1a/x", "https://a.b.c.d.e.f/x", "https://93.184.216.34/x", "https://93.184.216.34.5/x",
				"https://93.184.216/x", "https://93.184.216.256/x", "https://093.184.216.34/x", "https://10.0.0.1/x",
				"https://100.64.0.1/x", "https://192.168.1.10:8443/x", "https://hooks.example.com:8443", "mailto:a@b.test",
				"/relativa", "https:hooks.example.com/x", "https:/hooks.example.com/x", "https://hooks.example.com:8443:1/x",
				"https://user:pass@[::1]/x", "https://hooks.example.com/x?ñ", "https://hooks.example.com/\u007f",
				"https://hooks.example.com/\u0001", "https://hooks.example.com/x\ty", "httpss://hooks.example.com/x",
				"1https://hooks.example.com/x", "h-t+t.p://hooks.example.com/x", "https://*.example.com/x",
				"https://hooks.example.com:8443/x?y=1#z"));
		values.add("https://hooks.example.com/" + "a".repeat(2048 - "https://hooks.example.com/".length()));
		values.add("https://hooks.example.com/" + "a".repeat(2049 - "https://hooks.example.com/".length()));
		values.add("https://hooks.example.com/" + "a".repeat(2048));
		values.add("https://" + "a".repeat(63) + ".example/x");
		values.add("https://" + "a".repeat(64) + ".example/x");
		WebhookUrlPolicy strict = new WebhookUrlPolicy(false, false, WebhookCases::resolve);
		WebhookUrlPolicy insecure = new WebhookUrlPolicy(true, false, WebhookCases::resolve);
		WebhookUrlPolicy lax = new WebhookUrlPolicy(true, true, WebhookCases::resolve);
		List<Object> cases = new ArrayList<>();
		for (String url : values) {
			Map<String, Object> item = new LinkedHashMap<>();
			item.put("url", url);
			item.put("strict", parsed(strict, url));
			item.put("insecure", parsed(insecure, url));
			item.put("vetStrict", vetted(strict, url));
			item.put("vetLax", vetted(lax, url));
			cases.add(item);
		}
		return cases;
	}

	private static Map<String, Object> parsed(WebhookUrlPolicy policy, String url) {
		Map<String, Object> result = new LinkedHashMap<>();
		try {
			URI uri = policy.parse(url);
			result.put("scheme", uri.getScheme());
			result.put("host", uri.getHost());
			result.put("port", uri.getPort());
			result.put("rawPath", uri.getRawPath());
			result.put("rawQuery", uri.getRawQuery());
		}
		catch (WebhookUrlException ex) {
			result.put("error", ex.getMessage());
		}
		return result;
	}

	/** Lo que devuelve {@code vet}, o nulo si la dirección ni siquiera se lee. */
	private static Map<String, Object> vetted(WebhookUrlPolicy policy, String url) {
		URI uri;
		try {
			uri = policy.parse(url);
		}
		catch (WebhookUrlException ex) {
			return null;
		}
		Map<String, Object> result = new LinkedHashMap<>();
		try {
			result.put("address", policy.vet(uri).getHostAddress());
		}
		catch (WebhookUrlException ex) {
			result.put("error", ex.getMessage());
			result.put("temporary", ex.isTemporary());
		}
		return result;
	}

	// ------------------------------------------------------------- direcciones IP

	private static List<Object> addresses() throws Exception {
		List<String> values = List.of("127.0.0.1", "127.255.255.254", "10.1.2.3", "9.255.255.255", "11.0.0.0", "172.16.0.1",
				"172.31.255.255", "172.15.255.255", "172.32.0.1", "192.168.1.1", "192.167.255.255", "192.169.0.0",
				"169.254.169.254", "169.253.0.1", "169.255.0.1", "100.64.0.1", "100.127.255.255", "100.63.255.255",
				"100.128.0.1", "0.0.0.0", "0.1.2.3", "1.0.0.0", "224.0.0.1", "223.255.255.255", "239.255.255.255", "240.0.0.1",
				"255.255.255.255", "192.0.0.1", "192.0.1.0", "192.0.2.1", "192.0.3.0", "198.18.0.1", "198.19.255.255",
				"198.17.255.255", "198.20.0.1", "198.51.100.1", "198.51.101.0", "203.0.113.1", "203.0.114.0", "192.88.99.1",
				"192.88.98.0", "8.8.8.8", "93.184.216.34", "::1", "::", "fe80::1", "fec0::1", "fc00::1", "fd12::1", "ff02::1",
				"::ffff:10.0.0.1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "::ffff:169.254.169.254", "::10.0.0.1",
				"::8.8.8.8", "64:ff9b::a00:1", "64:ff9b::808:808", "2001:db8::1", "2001:db7::1", "2001:db9::1",
				"2002:a00:1::1", "2001::1", "2001:1ff::1", "2001:200::1", "2003::1", "100::1", "1fff:ffff::1", "2000::1",
				"3fff:ffff::1", "4000::1", "2606:4700::1111", "2a00:1450:4003:80f::200e", "2606:4700:4700::1111",
				"2001:0db8:0000:0000:0000:0000:0000:0001", "2130706433", "0x7f000001", "127.1", "127.0.1", "017700000001",
				"0177.0.0.1");
		List<Object> cases = new ArrayList<>();
		for (String value : values) {
			Map<String, Object> item = new LinkedHashMap<>();
			item.put("literal", value);
			try {
				InetAddress address = InetAddress.getByName(value);
				item.put("address", address.getHostAddress());
				item.put("isPublic", WebhookUrlPolicy.isPublic(address));
			}
			catch (UnknownHostException ex) {
				item.put("address", null);
				item.put("isPublic", null);
			}
			cases.add(item);
		}
		return cases;
	}

	// ------------------------------------------------------------- firma

	private static Map<String, Object> signatures() {
		Random random = new Random(GoldenGenerator.SEED);
		List<Object> signed = new ArrayList<>();
		String[] bodies = { "", "{\"eventId\":\"x\"}", "{\"razón\":\"Peña ñandú 東京 😀\"}", "a".repeat(5000) };
		for (int i = 0; i < 6; i++) {
			byte[] key = new byte[32];
			random.nextBytes(key);
			String secret = "whsec_" + Base64.getEncoder().encodeToString(key);
			String id = new UUID(random.nextLong(), random.nextLong()).toString();
			long timestamp = 1_700_000_000L + random.nextInt(100_000_000);
			String body = bodies[i % bodies.length];
			Map<String, Object> item = new LinkedHashMap<>();
			item.put("secret", secret);
			item.put("id", id);
			item.put("timestamp", timestamp);
			item.put("body", body);
			item.put("signature",
					WebhookSigner.sign(WebhookSigner.key(secret), id, timestamp, body.getBytes(StandardCharsets.UTF_8)));
			signed.add(item);
		}
		List<Object> keys = new ArrayList<>();
		for (String secret : new String[] { "whsec_", "whsec_AAAA", "whsec_AQIDBA==", "otro_AAAA", "WHSEC_AAAA", "",
				"whsec_AAA", "whsec_****", "whsec_AA AA", "whsec_-_-_" }) {
			Map<String, Object> item = new LinkedHashMap<>();
			item.put("secret", secret);
			try {
				item.put("key", Base64.getEncoder().encodeToString(WebhookSigner.key(secret)));
			}
			catch (IllegalArgumentException ex) {
				item.put("error", ex.getMessage());
			}
			keys.add(item);
		}
		Map<String, Object> json = new LinkedHashMap<>();
		json.put("signed", signed);
		json.put("keys", keys);
		json.put("newSecret", WebhookSigner.newSecret().replaceAll("[A-Za-z0-9+/=]", "x"));
		return json;
	}

	// ------------------------------------------------------------- cuerpo del aviso

	private static List<Object> bodies() throws Exception {
		Constructor<?> constructor = WebhookDeliveryService.class.getDeclaredConstructors()[0];
		Object[] arguments = new Object[constructor.getParameterCount()];
		Class<?>[] types = constructor.getParameterTypes();
		for (int i = 0; i < types.length; i++) {
			if (types[i] == JsonMapper.class) {
				arguments[i] = JsonMapper.builder().build();
			}
		}
		Object service = constructor.newInstance(arguments);
		Method body = WebhookDeliveryService.class.getDeclaredMethod("body", UUID.class, UUID.class, Claim.class,
				DocumentFacts.class);
		body.setAccessible(true);
		Method timestamp = WebhookDeliveryService.class.getDeclaredMethod("timestamp", Instant.class);
		timestamp.setAccessible(true);

		UUID tenant = UUID.fromString("0b8a4c6e-2f1d-4e3a-9b5c-7d6e5f4a3b2c");
		UUID document = UUID.fromString("1c9b5d7f-3a2e-4f4b-8c6d-8e7f6a5b4c3d");
		UUID subscription = UUID.fromString("2d0c6e8a-4b3f-4a5c-9d7e-9f8a7b6c5d4e");
		UUID event = UUID.fromString("3e1d7f9b-5c4a-4b6d-8e8f-0a9b8c7d6e5f");
		String key = "1501202501179001234500110010010000000011234567813";
		OffsetDateTime occurred = OffsetDateTime.of(2026, 1, 15, 10, 20, 30, 123_456_789, ZoneOffset.UTC);
		OffsetDateTime authorized = OffsetDateTime.of(2026, 1, 15, 10, 21, 0, 0, ZoneOffset.ofHours(-5));
		Object[][] variants = {
				{ "autorizada", "document.authorized", "AUTHORIZED", "01", 1, "1501202501", authorized, occurred },
				{ "autorizada sin fecha", "document.authorized", "AUTHORIZED", "01", 999_999_999, "1501202501", null,
						occurred.withNano(0) },
				{ "recibida", "document.received", "RECEIVED", "04", 25, null, null, occurred.withNano(999_999_999) },
				{ "devuelta con autorización anterior", "document.rejected", "RETURNED", "05", 7, "otra", authorized,
						occurred },
				{ "entregada", "document.delivered", "AUTHORIZED", "01", 12, key, authorized.withNano(500_000_000),
						occurred.withYear(1999) }, };
		List<Object> cases = new ArrayList<>();
		for (Object[] variant : variants) {
			Claim claim = new Claim(subscription, event, (String) variant[1], (String) variant[2],
					(OffsetDateTime) variant[7], 1);
			DocumentFacts facts = new DocumentFacts((String) variant[3], "001", "002", (int) variant[4], key,
					(String) variant[5], (OffsetDateTime) variant[6]);
			Map<String, Object> item = new LinkedHashMap<>();
			item.put("name", variant[0]);
			item.put("tenantId", tenant.toString());
			item.put("documentId", document.toString());
			item.put("claim", Map.of("subscriptionId", subscription.toString(), "eventId", event.toString(), "eventType",
					variant[1], "documentState", variant[2], "occurredAt", variant[7].toString()));
			Map<String, Object> factsJson = new LinkedHashMap<>();
			factsJson.put("documentType", variant[3]);
			factsJson.put("establishmentCode", "001");
			factsJson.put("emissionPointCode", "002");
			factsJson.put("sequence", variant[4]);
			factsJson.put("accessKey", key);
			factsJson.put("authorizationNumber", variant[5]);
			factsJson.put("authorizedAt", variant[6] == null ? null : variant[6].toString());
			item.put("facts", factsJson);
			item.put("body", new String((byte[]) body.invoke(service, tenant, document, claim, facts),
					StandardCharsets.UTF_8));
			cases.add(item);
		}
		// El aviso de prueba se arma en línea en attemptTest: se reproduce con el mismo mapa y el mismo formato.
		Map<String, Object> test = new LinkedHashMap<>();
		test.put("eventId", event.toString());
		test.put("eventType", "webhook.test");
		test.put("occurredAt", timestamp.invoke(null, occurred.toInstant()));
		test.put("tenantId", tenant.toString());
		test.put("subscriptionId", subscription.toString());
		Map<String, Object> item = new LinkedHashMap<>();
		item.put("name", "prueba");
		item.put("tenantId", tenant.toString());
		item.put("claim", Map.of("subscriptionId", subscription.toString(), "eventId", event.toString(), "eventType",
				"webhook.test", "occurredAt", occurred.toString()));
		item.put("body", JsonMapper.builder().build().writeValueAsString(test));
		cases.add(item);
		return cases;
	}

}
